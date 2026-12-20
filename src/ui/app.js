/* ==========================================================================
   Agent Workbench — T3 Code Crafted UI & Sub-Agent Thinking / Tool WorkLog
   ========================================================================== */

function loadBoolPref(key, fallback) {
  try {
    const val = localStorage.getItem(key);
    if (val === "true") return true;
    if (val === "false") return false;
  } catch {}
  return fallback;
}

function loadStrPref(key, fallback = "") {
  try {
    const val = localStorage.getItem(key);
    if (typeof val === "string") return val;
  } catch {}
  return fallback;
}

function loadJsonPref(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") return parsed;
  } catch {}
  return fallback;
}

function savePref(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {}
}

const state = {
  status: null,
  workspaces: [],
  chats: [],
  collabSummary: null,
  roleTemplates: [],
  autoReplyChats: [],
  autoReplyHistoryCache: new Map(), // sessionId -> Entry[] hydrated on demand from /api/audit
  pinnedAutoReplySessions: [],
  audit: [],
  selectedAuditId: null,
  auditFilter: "all",
  auditSearch: "",
  config: null,
  rawJsonMode: false,
  channelSessions: [],
  logs: [],
  pluginUi: {
    loaded: false,
    manifest: { plugins: [], navItems: [], scripts: [], styles: [], settingsSections: [], endpoints: {} },
    loadedStyleUrls: new Set(),
    loadedScriptUrls: new Set(),
    initializedGlobals: new Set(),
  },

  // Theme & T3 Code UI Preferences
  theme: (() => {
    try {
      return localStorage.getItem("workbench_theme") === "light" ? "light" : "dark";
    } catch {
      return "dark";
    }
  })(),
  expandTraces: loadBoolPref("workbench_expand_traces", false),
  chatStreamMode: loadStrPref("workbench_chat_stream_mode", "focus") === "full" ? "full" : "focus",
  hideNoiseGroups: loadBoolPref("workbench_hide_noise", true),
  showArchivedChats: loadBoolPref("workbench_show_archived", false),
  sidebarCollapsed: loadBoolPref("workbench_sidebar_collapsed", false),
  forceExpandAllRows: false,

  // Navigation & universal 2-pane split layout
  activeView: { kind: "new", id: "new" }, // { kind: "new", id: "new" } | { kind: "plugin", id } | { kind: "inbox", id: "inbox" } | { kind: "automations", id: "automations" } | { kind: "chat", id } | { kind: "autoreply", id } | null
  secondaryView: null, // any second view when splitView === true
  splitView: false,
  pendingSearchJump: null, // { token, kind, id, messageId, entryId, role, query, applied, suppressAutoScrollUntil, expiresAt }
  collapsedCategories: { collab: false, autoreply: false },
  collapsedWorkspaces: loadJsonPref("workbench_collapsed_workspaces", {}),

  // New Chat Home composer preferences & draft state
  newChat: {
    workspaceId: loadStrPref("workbench_new_chat_workspace", ""),
    cwd: loadStrPref("workbench_new_chat_cwd", ""),
    provider: loadStrPref("workbench_new_chat_provider", ""),
    model: loadStrPref("workbench_new_chat_model", ""),
    effort: loadStrPref("workbench_new_chat_effort", ""),
    mode: loadStrPref("workbench_new_chat_mode", "auto") || "auto",
    roles: new Set(),
    submitting: false,
  },

  // Settings modal & Remote Access state
  settingsOpen: false,
  settingsTab: "config",
  mobileDrawerOpen: false,
  authStatus: null,
  remoteInfo: null,
  remotePair: null,
  selectedPairBaseUrl: "",

  // Per-view composer preferences & drafts
  autoReplyComposerMode: "direct",
  autoReplyThreadsOpen: new Set(),
  autoReplyDispatchOpen: new Set(),
  drafts: new Map(),
  timelineScrollState: new Map(), // `${slotName}:${draftKey}` -> { scrollTop, wasAtBottom, scrollHeight, anchorId, anchorOffset, updatedAt }

  // Per-chat collaboration group UI state
  groupMembersOpen: false,
  chatMemberFilter: new Map(), // legacy inert map kept for backward compatibility
  chatEditingMember: new Map(), // chatId -> memberId | ""
  chatRoleUnread: new Map(), // chatId -> Set<memberId>
  chatReplyTo: new Map(), // chatId -> replyTo | null
  chatSelectedMentions: new Map(), // chatId -> Map(label -> { memberId, role, label })
  chatWorkerExpandState: new Map(), // chatId -> Map(msgId -> boolean)
  chatLongMsgExpandState: new Map(), // chatId -> Map(msgId -> boolean)
  chatSystemGroupExpandState: new Map(), // chatId -> Map(groupKey -> boolean)
  chatSystemPillExpandState: new Map(), // chatId -> Map(msgId -> boolean)
  chatNextStepRunning: new Map(), // chatId -> stepKey
  chatNextStepExecuted: new Map(), // chatId -> Set<stepKey>
  liveBarExpanded: new Set(), // chatId set when >3 parallel workers attached bar is expanded
  openQueuePopover: null, // { chatId, memberId } | null
  liveStepsCollapsed: new Set(), // "${chatId}:${memberId}" live bubble mini steps manually collapsed state (default expanded)
  drawerStepsExpanded: new Set(), // "${chatId}:${memberId}" workbench member drawer steps open state
  liveLastPercent: new Map(), // "${chatId}:${memberId}" -> last animated percent for smooth bar transitions
  chatRecoveryActionInFlight: new Map(), // chatId -> "resuming" | "discarding"
  mentionMenu: {
    open: false,
    chatId: "",
    query: "",
    startIndex: -1,
    activeIndex: 0,
    items: [],
  },

  // Modal context
  inviteRoleModalChatId: "",
  inviteRoleModalRole: "dev",
  sendChannelModalChatId: "",
  pendingSendDelivery: null, // { chatId, dispatch: async ({ interrupt, clearQueue }) => void }
  manualInterruptModalChatId: "",
  workspaceModal: {
    mode: "create",
    workspaceId: "",
    name: "",
    color: "",
    folders: [],
    folderMeta: new Map(),
    saving: false,
    picking: false,
    onCreated: null,
  },
  moveChatWsModalChatId: "",

  // T3 Code Composer shared state (models, attachments, slash, history, expand)
  models: [],
  providers: [],
  defaultProvider: "",
  cliProvidersUi: {
    detecting: false,
    busyIds: new Set(),
    expandedPaths: new Set(),
    expandedModels: new Set(),
    draftPaths: new Map(), // providerId -> { binPath, codexHome }
  },
  extensionTemplates: [],
  inboxCount: 0,
  automationsActiveCount: 0,
  notifiedInboxIds: new Set(),
  rewindModalChatId: "",
  rewindModalHighlightId: "",
  rewindCheckpoints: [],
  rewindLoading: false,
  chatCheckpointsCache: new Map(), // chatId -> checkpoint[]
  compactingChats: new Set(),
  retryingMsgKeys: new Set(),
  draftAttachments: new Map(), // draftKey -> Attachment[]
  inputHistory: new Map(), // draftKey -> string[]
  inputHistoryCursor: new Map(), // draftKey -> number
  composerExpanded: new Set(), // draftKey
  slashMenu: {
    open: false,
    draftKey: "",
    query: "",
    activeIndex: 0,
    items: [],
  },

  // WorkLog & retroactive transcript trace state
  conversationTraces: new Map(),
  workGroupState: new Map(),
  workRowState: new Map(),
  inlineAuditTraceOpen: new Set(),

  // Per-chat composer controller cache (for live element chips & code quote insertion)
  chatComposerCtrls: new Map(),

  // Per-slot render key cache to preserve focus/cursor across high-frequency SSE ticks
  slotKeys: { primary: "", secondary: "" },
  liveRenderKeys: { primary: "", secondary: "" },
  inlineRename: null, // { chatId, originalTitle, inputEl, settled, composing, cleanup } | null
};

const SVG = {
  send: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"/><polyline points="5 12 12 5 19 12"/></svg>',
  split: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" y1="3" x2="12" y2="21"/></svg>',
  close: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  pause: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/></svg>',
  play: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="6 4 20 12 6 20 6 4"/></svg>',
  stop: '<svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="2.5"/></svg>',
  check: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>',
  x: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>',
  arrowRight: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="5" y1="12" x2="19" y2="12"/><polyline points="12 5 19 12 12 19"/></svg>',
  external: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></svg>',
  sun: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>',
  moon: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/></svg>',
  sidebarToggle: '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><line x1="9" y1="4" x2="9" y2="20"/></svg>',
  chevronDown: '<svg class="chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
  chevronRight: '<svg class="wl-chevron" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 18 15 12 9 6"/></svg>',
  brain: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 2a3.5 3.5 0 0 0-3.2 4.9A3.5 3.5 0 0 0 4 10.2a3.5 3.5 0 0 0 1.4 6.5A3.5 3.5 0 0 0 9.5 22H12V2H9.5z"/><path d="M14.5 2a3.5 3.5 0 0 1 3.2 4.9 3.5 3.5 0 0 1 2.3 3.3 3.5 3.5 0 0 1-1.4 6.5A3.5 3.5 0 0 1 14.5 22H12V2h2.5z"/></svg>',
  terminal: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>',
  file: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
  edit: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/></svg>',
  search: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>',
  folder: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  folderSm: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>',
  folderPlus: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>',
  folderMove: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/><polyline points="12 11 15 14 12 17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>',
  gearSm: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
  wsChevron: '<svg class="ws-chevron" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
  tool: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/></svg>',
  branch: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/></svg>',
  layers: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/></svg>',
  users: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/></svg>',
  reply: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 0 0-4-4H4"/></svg>',
  at: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-3.92 7.94"/></svg>',
  sparkles: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.3L19 10l-5.1 1.7L12 17l-1.9-5.3L5 10l5.1-1.7L12 3z"/><path d="M5 3v4M3 5h4M19 17v4M17 19h4"/></svg>',
  chat: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
  plus: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  paperclip: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M21.44 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/></svg>',
  image: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>',
  slash: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="16" y1="4" x2="8" y2="20"/></svg>',
  bolt: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
  compass: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polygon points="16.24 7.76 14.12 14.12 7.76 16.24 9.88 9.88 16.24 7.76"/></svg>',
  signal: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="20" x2="4" y2="16"/><line x1="10" y1="20" x2="10" y2="12"/><line x1="16" y1="20" x2="16" y2="8"/><line x1="22" y1="20" x2="22" y2="4"/></svg>',
  expand: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
  shrink: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="3" y1="21" x2="10" y2="14"/></svg>',
  fileText: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>',
  refChat: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/><path d="M8 9h8"/><path d="M8 13h5"/></svg>',
  menu: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="20" y2="12"/><line x1="4" y1="17" x2="20" y2="17"/></svg>',
  moreHorizontal: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="5" cy="12" r="1.4" fill="currentColor"/><circle cx="12" cy="12" r="1.4" fill="currentColor"/><circle cx="19" cy="12" r="1.4" fill="currentColor"/></svg>',
  archive: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="21 8 21 21 3 21 3 8"/><rect x="1" y="3" width="22" height="5"/><line x1="10" y1="12" x2="14" y2="12"/></svg>',
  pin: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
  pinOff: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="2" y1="2" x2="22" y2="22"/><path d="M12 17v5"/><path d="M9 9v1.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/><path d="M15 9.34V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H7.89"/></svg>',
  pinSm: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>',
  trash: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/><path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/></svg>',
  refresh: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/></svg>',
  alertTriangle: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>',
  flask: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 3h6"/><path d="M10 3v6.2L5.2 18a2 2 0 0 0 1.7 3h10.2a2 2 0 0 0 1.7-3L14 9.2V3"/><path d="M7.5 15h9"/></svg>',
  sysInfo: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>',
  sysSuccess: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><polyline points="8.5 12.5 10.8 14.8 15.8 9.5"/></svg>',
  sysWarn: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12.5"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>',
  sysError: '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/></svg>',
  mic: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="23"/><line x1="8" y1="23" x2="16" y2="23"/></svg>',
  shield: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/></svg>',
  rewind: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><polyline points="1 4 1 10 7 10"/><path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10"/></svg>',
  fork: '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><circle cx="18" cy="6" r="3"/><path d="M18 9v1a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2V9"/><path d="M12 12v3"/></svg>',
  download: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>',
  settings: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>',
};

const CLI_PROVIDER_ORDER = ["agy", "codex", "claude"];

const CLI_PROVIDER_META = {
  agy: { id: "agy", name: "Antigravity", shortLabel: "Antigravity" },
  codex: { id: "codex", name: "Codex CLI", shortLabel: "Codex" },
  claude: { id: "claude", name: "Claude Code", shortLabel: "Claude" },
};

const DEFAULT_MODELS_UI = [
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", baseId: "gemini-2.5-pro", baseLabel: "Gemini 2.5 Pro", effort: "", effortMode: "suffix", provider: "Google", cliProvider: "agy" },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", baseId: "gemini-2.5-flash", baseLabel: "Gemini 2.5 Flash", effort: "", effortMode: "suffix", provider: "Google", cliProvider: "agy" },
  { id: "claude-opus-4-1", label: "Claude Opus 4.1", baseId: "claude-opus-4-1", baseLabel: "Claude Opus 4.1", effort: "", effortMode: "suffix", provider: "Anthropic", cliProvider: "agy" },
  { id: "claude-sonnet-4-5", label: "Claude Sonnet 4.5", baseId: "claude-sonnet-4-5", baseLabel: "Claude Sonnet 4.5", effort: "", effortMode: "suffix", provider: "Anthropic", cliProvider: "agy" },
  { id: "gpt-5", label: "GPT-5", baseId: "gpt-5", baseLabel: "GPT-5", effort: "", effortMode: "suffix", provider: "OpenAI", cliProvider: "agy" },
  { id: "gpt-5-codex", label: "GPT-5 Codex", baseId: "gpt-5-codex", baseLabel: "GPT-5 Codex", effort: "", effortMode: "suffix", provider: "OpenAI", cliProvider: "agy" },
  { id: "o3", label: "OpenAI o3", baseId: "o3", baseLabel: "OpenAI o3", effort: "", effortMode: "suffix", provider: "OpenAI", cliProvider: "agy" },
  { id: "o4-mini", label: "OpenAI o4-mini", baseId: "o4-mini", baseLabel: "OpenAI o4-mini", effort: "", effortMode: "suffix", provider: "OpenAI", cliProvider: "agy" },
];

const EFFORT_ORDER = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

const EFFORT_LABELS = {
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
};

const SHORT_EFFORT_LABELS = {
  none: "None",
  minimal: "Min",
  low: "Low",
  medium: "Med",
  high: "High",
  xhigh: "XHigh",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persist",
};

const EFFORT_SUFFIX_RE = /^(.*)-(none|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i;

const MODE_META = {
  auto: { label: "Auto", desc: "全自动执行（自主调研、改代码与调用工具）" },
  plan: { label: "Plan", desc: "规划模式（先调研与制定方案，不直接修改代码）" },
  "accept-edits": { label: "Accept Edits", desc: "编辑放行（自动应用代码修改，谨慎执行命令）" },
};

const SETTINGS_HEADINGS = {
  config: "规则与配置",
  memory: "长期记忆（工作流与经验）",
  extensions: "扩展与能力（Skills / Rules / MCP / 模板）",
  remote: "远程访问与移动端",
  monitor: "运行监控与日志",
  audit: "全量原始审计",
};

const PERMISSION_MODE_OPTIONS = [
  { value: "readonly", label: "只读", title: "只读模式：拦截写文件与非只读命令" },
  { value: "safe_auto", label: "安全自动", title: "安全自动模式：工作区内常规操作放行，高危操作需人工审批" },
  { value: "full_auto", label: "全自动", title: "全自动模式：放行全部操作并记录高危审计日志" },
];

const REASON_LABELS = {
  dm_whitelisted: "私聊命中",
  group_mentioned: "群聊 @我命中",
  dm_thread_followup: "私聊活跃线程追问",
  group_mentioned_thread_followup: "群聊活跃线程追问",
  group_non_mr_ignored: "群聊非 MR/代码功能咨询已跳过",
  group_mr_matched: "群聊 MR 评审命中",
  group_code_query_matched: "群聊代码/功能咨询命中",
  group_mr_thread_followup: "群聊活跃话题追问",
  group_mr_triage_pending: "群聊 @我 待快速模型判定",
  group_mr_llm_accept: "群聊快速模型判定需回复（MR/代码功能咨询）",
  group_mr_llm_reject: "群聊快速模型判定跳过（非 MR/代码功能咨询）",
  group_mr_fallback_match: "群聊模型回退命中（MR/代码功能咨询）",
  reply_to_delegated_human: "回复本人委托消息",
  human_explicit_delegation: "本人 /agent 指派",
  pinned_group_llm_accept: "置顶群快速模型判定需回复",
  pinned_group_llm_reject: "置顶群快速模型判定无需回复",
  pinned_group_fallback_topic_match: "置顶群模型回退命中主题",
  pinned_group_triage_pending: "置顶群待快速模型分析",
  dm_llm_accept: "私聊快速模型判定需回复",
  dm_llm_reject: "私聊快速模型判定无需回复",
  dm_fallback_topic_match: "私聊模型回退命中主题",
  dm_triage_pending: "私聊待快速模型分析",
  bot_triage_pending: "机器人待快速模型分析",
  bot_llm_new_chat: "机器人快速模型新建协作群",
  bot_llm_reuse_chat: "机器人快速模型复用协作群",
  bot_llm_reject: "机器人快速模型判定忽略",
  bot_triage_error: "机器人快速模型异常已忽略",
  bot_collab_unavailable: "机器人未配置协作群处理器",
  reply_to_human_message: "回复本人消息（已保护）",
  human_active_in_session: "本人刚发言冷却中",
  topic_not_matched: "非目标主题",
  bot_sender: "服务号/机器人",
  not_in_whitelist: "不在白名单",
  group_not_mentioned: "群聊未 @我",
  self_message: "本人发言",
  self_message_delegated: "本人发言（已委托）",
  stale_history: "历史同步",
  owner_direct_send: "控制台直发",
  master_direct_send: "主对话代发",
  collab_chat_reply: "协作对话回发",
  owner_session_prompt: "主人指示 Agent",
  plugin_channel: "外部插件通道",
  plugin_bot_message: "外部机器人消息",
  channel_proxy_reply: "群内 @我 · 机器人代回",
  channel_managed_ignored: "插件通道已接管（忽略重复）",
};

const COLLAB_STARTERS = [
  "先帮我梳理一下当前需求的技术方案和需要拉入的角色",
  "拉一位研发进群排查并修复问题，完成后再拉测试做回归验证",
  "拉一位 MR 评审进群 review 他人 MR，无阻塞时打开 MR 页面以我本人身份核准并回复群里",
  "拉一位 MR 评审进群跟踪我提交的 MR 评审意见，有阻塞让研发自动修",
];

const WORKSPACE_NONE = "__none__";

const WORKSPACE_COLORS = [
  { value: "", label: "默认", swatch: "#71717b" },
  { value: "#3b82f6", label: "蓝色", swatch: "#3b82f6" },
  { value: "#22c55e", label: "绿色", swatch: "#22c55e" },
  { value: "#f59e0b", label: "琥珀", swatch: "#f59e0b" },
  { value: "#a855f7", label: "紫色", swatch: "#a855f7" },
  { value: "#ec4899", label: "玫红", swatch: "#ec4899" },
  { value: "#06b6d4", label: "青色", swatch: "#06b6d4" },
];

// ==================== Native macOS Titlebar, Theme & UI Preference Helpers ====================

const WINDOW_DRAG_REGION_SELECTOR = "[data-window-drag-region], .sidebar-head, .chat-topbar, .wb-tabbar, .wb-tabs, [data-wb-tabs]";
const WINDOW_DRAG_EXCLUDE_SELECTOR = [
  "button",
  "a",
  "input",
  "select",
  "textarea",
  "label",
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menu"]',
  ".wb-tab",
  ".wb-resizer",
  ".tb-more-menu",
  ".gc-workspace-popover",
  "[data-no-drag]",
].join(", ");

function postNativeWindowMessage(payload) {
  try {
    window.webkit?.messageHandlers?.nativeBrowser?.postMessage(payload);
  } catch {}
}

function hasNativeMacTitlebar() {
  return Boolean(window.__WORKBENCH_NATIVE_MAC_TITLEBAR__ === true && window.webkit?.messageHandlers?.nativeBrowser);
}

function extractNativeFullscreenFlag(ev) {
  if (typeof ev?.detail === "boolean") return ev.detail;
  if (ev?.detail && typeof ev.detail === "object") {
    if (typeof ev.detail.fullscreen === "boolean") return ev.detail.fullscreen;
    if (typeof ev.detail.isFullscreen === "boolean") return ev.detail.isFullscreen;
    if (typeof ev.detail.fullScreen === "boolean") return ev.detail.fullScreen;
    if (typeof ev.detail.isFullScreen === "boolean") return ev.detail.isFullScreen;
  }
  return window.__WORKBENCH_MAC_FULLSCREEN__ === true;
}

function syncNativeMacWindowClasses(fullscreenOverride) {
  const docEl = document.documentElement;
  docEl.classList.toggle("native-mac-titlebar", window.__WORKBENCH_NATIVE_MAC_TITLEBAR__ === true);
  const isFullscreen =
    typeof fullscreenOverride === "boolean"
      ? fullscreenOverride
      : window.__WORKBENCH_MAC_FULLSCREEN__ === true;
  docEl.classList.toggle("native-mac-fullscreen", Boolean(isFullscreen));
}

function isWindowDragTarget(target) {
  if (!(target instanceof Element)) return false;
  if (!target.closest(WINDOW_DRAG_REGION_SELECTOR)) return false;
  if (target.closest(WINDOW_DRAG_EXCLUDE_SELECTOR)) return false;
  return true;
}

function ensureWorkbenchDragRegions() {
  const wbPane = document.getElementById("workbenchPane");
  if (!wbPane) return;
  wbPane.querySelectorAll(".wb-tabbar").forEach((tabbar) => {
    if (!tabbar.hasAttribute("data-window-drag-region")) {
      tabbar.setAttribute("data-window-drag-region", "");
    }
  });
  wbPane.querySelectorAll(".wb-tabs-scroll, .wb-tabs, [data-wb-tabs]").forEach((tabsScroll) => {
    if (!tabsScroll.hasAttribute("data-window-drag-region")) {
      tabsScroll.setAttribute("data-window-drag-region", "");
    }
  });
}

function applySidebarCollapsed(collapsed, { persist = true, notifyLayout = true } = {}) {
  state.sidebarCollapsed = Boolean(collapsed);
  document.documentElement.classList.toggle("sidebar-collapsed", state.sidebarCollapsed);
  if (persist) {
    savePref("workbench_sidebar_collapsed", state.sidebarCollapsed);
  }
  const collapseBtn = document.getElementById("btnToggleSidebar");
  if (collapseBtn) {
    collapseBtn.setAttribute("aria-expanded", state.sidebarCollapsed ? "false" : "true");
  }
  document.querySelectorAll("[data-expand-sidebar]").forEach((btn) => {
    btn.setAttribute("aria-expanded", state.sidebarCollapsed ? "false" : "true");
  });
  if (notifyLayout) {
    requestAnimationFrame(() => window.AgentWorkbench?.syncNativeBrowserBounds?.({ force: true }));
    setTimeout(() => window.AgentWorkbench?.syncNativeBrowserBounds?.({ force: true }), 220);
  }
}

function toggleDesktopSidebar(forceValue) {
  if (isMobileViewport()) {
    toggleMobileDrawer();
    return;
  }
  const next = typeof forceValue === "boolean" ? forceValue : !state.sidebarCollapsed;
  applySidebarCollapsed(next);
}

function renderSidebarExpandBtnHtml() {
  return `<button type="button" class="icon-btn sidebar-expand-btn" data-expand-sidebar title="展开侧边栏 (⌘\\)" aria-label="展开侧边栏" aria-expanded="${state.sidebarCollapsed ? "false" : "true"}">${SVG.sidebarToggle}</button>`;
}

const THEME_CHROME_COLORS = {
  light: "#ffffff",
  dark: "#141518",
};

let pendingMobileChromeResync = false;

function replaceHeadMeta(name, id, content) {
  const head = document.head || document.getElementsByTagName("head")[0];
  if (!head) return null;
  const existing = Array.from(document.querySelectorAll(`meta[name="${name}"]`));
  const fresh = document.createElement("meta");
  fresh.setAttribute("name", name);
  if (id) fresh.setAttribute("id", id);
  fresh.setAttribute("content", content);
  for (const node of existing) {
    node.remove();
  }
  head.appendChild(fresh);
  return fresh;
}

function hasVisibleThemeOverlay() {
  return Boolean(
    state.mobileDrawerOpen ||
      state.settingsOpen ||
      document.querySelector(".modal-backdrop:not(.hidden), .cref-modal-backdrop:not(.hidden)"),
  );
}

function syncBrowserThemeChrome(theme, { refreshMeta = true } = {}) {
  const isLight = theme === "light";
  const mode = isLight ? "light" : "dark";
  const color = isLight ? THEME_CHROME_COLORS.light : THEME_CHROME_COLORS.dark;
  const docEl = document.documentElement;
  if (docEl) {
    docEl.style.colorScheme = mode;
    docEl.style.backgroundColor = color;
  }
  if (document.body) {
    document.body.style.colorScheme = mode;
    document.body.style.backgroundColor = color;
  }
  if (refreshMeta) {
    replaceHeadMeta("color-scheme", "colorSchemeMeta", mode);
    replaceHeadMeta("theme-color", "themeColorMeta", color);
    const statusBarMeta =
      document.getElementById("appleStatusBarStyleMeta") ||
      document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]');
    if (statusBarMeta) {
      statusBarMeta.setAttribute("content", "default");
    }
  }
}

function flushPendingMobileChromeResync() {
  if (!pendingMobileChromeResync || hasVisibleThemeOverlay()) return;
  pendingMobileChromeResync = false;
  requestAnimationFrame(() => {
    syncBrowserThemeChrome(state.theme, { refreshMeta: true });
  });
}

function applyTheme(theme) {
  state.theme = theme === "light" ? "light" : "dark";
  const isLight = state.theme === "light";
  document.documentElement.classList.add("theme-switching");
  document.documentElement.classList.toggle("dark", !isLight);
  syncBrowserThemeChrome(state.theme, { refreshMeta: true });
  void document.documentElement.offsetHeight;
  requestAnimationFrame(() => {
    document.documentElement.classList.remove("theme-switching");
    syncBrowserThemeChrome(state.theme, { refreshMeta: false });
  });
  if (hasVisibleThemeOverlay()) {
    pendingMobileChromeResync = true;
  }
  savePref("workbench_theme", state.theme);
  const btn = document.getElementById("btnToggleTheme");
  if (btn) {
    btn.innerHTML = isLight ? SVG.moon : SVG.sun;
    btn.title = isLight ? "切换至深色模式 (Dark)" : "切换至浅色模式 (Light)";
  }
  postNativeWindowMessage({ action: "setWindowTheme", theme: isLight ? "light" : "dark" });
}

function toggleTheme() {
  applyTheme(state.theme === "dark" ? "light" : "dark");
}

function syncPreferenceControls() {
  const expandCb = document.getElementById("prefExpandTraces");
  if (expandCb) expandCb.checked = state.expandTraces;
  const noiseBtn = document.getElementById("btnToggleNoiseGroups");
  if (noiseBtn) {
    noiseBtn.classList.toggle("active", state.hideNoiseGroups);
    noiseBtn.textContent = state.hideNoiseGroups ? "降噪" : "全部";
  }
}

function getChatStateMap(rootMap, chatId) {
  let inner = rootMap.get(chatId);
  if (!inner) {
    inner = new Map();
    rootMap.set(chatId, inner);
  }
  return inner;
}

function setExpandTraces(nextVal, { forceAll = false } = {}) {
  state.expandTraces = Boolean(nextVal);
  state.forceExpandAllRows = Boolean(forceAll && state.expandTraces);
  savePref("workbench_expand_traces", state.expandTraces);
  for (const key of state.workGroupState.keys()) {
    if (!String(key).startsWith("live:")) state.workGroupState.delete(key);
  }
  state.workRowState.clear();
  syncPreferenceControls();
  renderWorkspace({ force: true });
}

function setChatStreamMode(nextMode) {
  const mode = nextMode === "full" ? "full" : "focus";
  if (state.chatStreamMode === mode) return;
  state.chatStreamMode = mode;
  savePref("workbench_chat_stream_mode", mode);
  renderWorkspace({ force: true });
}

function setHideNoiseGroups(nextVal) {
  state.hideNoiseGroups = Boolean(nextVal);
  savePref("workbench_hide_noise", state.hideNoiseGroups);
  syncPreferenceControls();
  renderSidebar();
}

// ==================== Formatting & Markdown ====================

function esc(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtTime(ts) {
  if (!ts) return "--";
  return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function fmtTimeShort(ts) {
  if (!ts) return "--";
  return new Date(ts).toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
}

function fmtDateTime(ts) {
  if (!ts) return "--";
  return new Date(ts).toLocaleString("zh-CN", { hour12: false });
}

function fmtShortAgo(ts) {
  if (!ts) return "";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return "刚刚";
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  const hr = Math.round(min / 60);
  if (hr < 24) return `${hr}h`;
  return `${Math.round(hr / 24)}d`;
}

function fmtAgo(ts) {
  if (!ts) return "从未";
  const sec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (sec < 60) return `${sec}秒前`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}分钟前`;
  const hr = min / 60;
  if (hr < 24) return `${hr.toFixed(1)}小时前`;
  return `${Math.round(hr / 24)}天前`;
}

function fmtDuration(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return "";
  if (n < 1000) return `${Math.round(n)}ms`;
  const totalSec = Math.round(n / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const remSec = totalSec % 60;
  if (totalMin < 60) {
    return remSec > 0 ? `${totalMin}m ${remSec}s` : `${totalMin}m`;
  }
  const hrs = Math.floor(totalMin / 60);
  const remMin = totalMin % 60;
  return remMin > 0 ? `${hrs}h ${remMin}m` : `${hrs}h`;
}

function renderDiffStatHtml(diffStats) {
  if (!diffStats || (!diffStats.added && !diffStats.removed)) return "";
  return `<span class="diff-stat"><span class="diff-add">+${Number(diffStats.added || 0)}</span><span class="diff-del">-${Number(diffStats.removed || 0)}</span></span>`;
}

// ==================== Safe Markdown Renderer ====================

const MD_SAFE_COLOR_MAP = {
  info: "var(--green)",
  success: "var(--green)",
  green: "var(--green)",
  warning: "var(--amber-fg)",
  warn: "var(--amber-fg)",
  orange: "var(--amber-fg)",
  amber: "var(--amber-fg)",
  comment: "var(--text-muted)",
  gray: "var(--text-muted)",
  grey: "var(--text-muted)",
  danger: "var(--red-fg)",
  error: "var(--red-fg)",
  red: "var(--red-fg)",
  blue: "var(--blue)",
  primary: "var(--blue)",
  purple: "var(--gc-ar-fg)",
  violet: "var(--gc-ar-fg)",
  teal: "var(--ar-peer-5-fg)",
  cyan: "var(--ar-peer-5-fg)",
  pink: "var(--ar-peer-6-fg)",
  rose: "var(--ar-peer-6-fg)",
};

function sanitizeMarkdownColor(rawColor) {
  const val = String(rawColor ?? "").trim().toLowerCase();
  if (!val) return "";
  if (Object.prototype.hasOwnProperty.call(MD_SAFE_COLOR_MAP, val)) {
    return MD_SAFE_COLOR_MAP[val];
  }
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6})$/.test(val)) {
    return val;
  }
  return "";
}

function unescapeMarkdownUrl(rawUrl) {
  return String(rawUrl ?? "").replace(/\\([\\`*_{}[\]()#+\-.!=~|&?/:%])/g, "$1");
}

function isSafeHttpUrl(rawUrl) {
  const u = String(rawUrl ?? "").trim();
  if (!/^https?:\/\/[^\s<>'"\u0000-\u001f]+$/i.test(u)) return false;
  return true;
}

function isSafeFileUrl(rawUrl) {
  const u = String(rawUrl ?? "").trim();
  return /^file:\/\/[^\s<>'"\u0000-\u001f]+$/i.test(u);
}

function findMatchingCodeSpanEnd(str, startIdx, tickCount) {
  let j = startIdx;
  while (j < str.length) {
    if (str[j] === "`") {
      let run = 0;
      while (j + run < str.length && str[j + run] === "`") run++;
      if (run === tickCount) return j;
      j += run;
      continue;
    }
    j++;
  }
  return -1;
}

function hasUnescapedPipe(line) {
  const s = String(line ?? "");
  let escaped = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < s.length && s[i + run] === "`") run++;
      const end = findMatchingCodeSpanEnd(s, i + run, run);
      if (end !== -1) {
        i = end + run - 1;
        continue;
      }
      i += run - 1;
      continue;
    }
    if (ch === "|") return true;
  }
  return false;
}

function splitMarkdownTableRow(line) {
  const trimmed = String(line ?? "").trim();
  if (!trimmed || !hasUnescapedPipe(trimmed)) return null;

  const cells = [];
  let cur = "";
  let escaped = false;
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (escaped) {
      cur += ch === "|" ? "|" : `\\${ch}`;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "`") {
      let run = 0;
      while (i + run < trimmed.length && trimmed[i + run] === "`") run++;
      const end = findMatchingCodeSpanEnd(trimmed, i + run, run);
      if (end !== -1) {
        const span = trimmed.slice(i, end + run).replace(/\\\|/g, "|");
        cur += span;
        i = end + run - 1;
        continue;
      }
      cur += trimmed.slice(i, i + run);
      i += run - 1;
      continue;
    }
    if (ch === "|") {
      cells.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (escaped) cur += "\\";
  cells.push(cur);

  if (trimmed.startsWith("|") && cells.length > 0 && cells[0] === "") {
    cells.shift();
  }
  let trailingEscapes = 0;
  for (let i = trimmed.length - 2; i >= 0 && trimmed[i] === "\\"; i--) {
    trailingEscapes++;
  }
  const endsWithUnescapedPipe = trimmed.endsWith("|") && trailingEscapes % 2 === 0;
  if (endsWithUnescapedPipe && cells.length > 0 && cells[cells.length - 1] === "") {
    cells.pop();
  }

  return cells.map((c) => c.trim());
}

function parseMarkdownTableSeparator(line, expectedCols) {
  const cells = splitMarkdownTableRow(line);
  if (!cells || cells.length === 0 || cells.length !== expectedCols) return null;
  const aligns = [];
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/.test(cell)) return null;
    const left = cell.startsWith(":");
    const right = cell.endsWith(":");
    aligns.push(left && right ? "center" : right ? "right" : left ? "left" : "");
  }
  return aligns;
}

function parseBalancedParenDest(str, openParenIdx) {
  if (str[openParenIdx] !== "(") return null;
  let i = openParenIdx + 1;
  while (i < str.length && str[i] === " ") i++;

  // Optional <url> syntax inside (...)
  if (str[i] === "<") {
    const closeAngle = str.indexOf(">", i + 1);
    if (closeAngle !== -1) {
      let after = closeAngle + 1;
      while (after < str.length && str[after] !== ")") after++;
      if (after < str.length && str[after] === ")") {
        return { rawDest: str.slice(i + 1, closeAngle).trim(), endIdx: after };
      }
    }
  }

  let depth = 0;
  let j = openParenIdx + 1;
  while (j < str.length) {
    const ch = str[j];
    if (ch === "\\" && j + 1 < str.length) {
      j += 2;
      continue;
    }
    if (ch === "(") {
      depth++;
      j++;
      continue;
    }
    if (ch === ")") {
      if (depth === 0) {
        let inner = str.slice(openParenIdx + 1, j).trim();
        // Strip optional title suffix: url "title" or url 'title'
        const titleMatch = inner.match(/^(\S+)\s+(?:"[^"]*"|'[^']*')$/);
        if (titleMatch) inner = titleMatch[1];
        return { rawDest: inner, endIdx: j };
      }
      depth--;
      j++;
      continue;
    }
    j++;
  }
  return null;
}

function findBalancedBracketClose(str, openBracketIdx) {
  if (str[openBracketIdx] !== "[") return -1;
  let depth = 0;
  for (let i = openBracketIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === "\\" && i + 1 < str.length) {
      i++;
      continue;
    }
    if (ch === "\u0000") {
      const endTok = str.indexOf("\u0000", i + 1);
      if (endTok !== -1) {
        i = endTok;
        continue;
      }
    }
    if (ch === "[") {
      depth++;
    } else if (ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function restoreMarkdownTokens(str, tokens) {
  let out = str;
  for (let pass = 0; pass < 4 && out.includes("\u0000T"); pass++) {
    out = out.replace(/\u0000T(\d+)\u0000/g, (_m, idx) => tokens[Number(idx)] ?? "");
  }
  return out;
}

function formatSafeMarkdownTextSpans(rawText, tokens) {
  const stash = (html) => {
    const id = tokens.length;
    tokens.push(html);
    return `\u0000T${id}\u0000`;
  };

  // Protect backslash escapes so escaped punctuation stays literal & never triggers formatting
  let s = String(rawText ?? "").replace(/\\([\\`*_{}[\]()#+\-.!=~|>])/g, (_m, ch) => stash(esc(ch)));

  // HTML-escape all remaining raw characters (blocks all raw HTML / XSS)
  s = esc(s);

  // Bold: **text** (allows single * inside) and punctuation/space-bounded __text__
  s = s.replace(/\*\*(?!\s)((?:[^*\n]|\*(?!\*))+?)(?<!\s)\*\*/g, "<strong>$1</strong>");
  s = s.replace(
    /(^|[\s([{"'（【「])__(?!\s)([^_\n]+?)(?<!\s)__(?=$|[\s.,;:!?)\]}"'）】」。，；！？])/g,
    "$1<strong>$2</strong>",
  );

  // Strikethrough: ~~text~~
  s = s.replace(/~~(?!\s)([^~\n]+?)(?<!\s)~~/g, "<del>$1</del>");

  // Safe Italic: *text* (never matches lone wildcards like *.example.com or spaced math)
  s = s.replace(/(^|[^*\\])\*(?!\s|\*)([^\n*]+?)(?<!\s)\*(?!\*)/g, "$1<em>$2</em>");

  // Safe Italic: _text_ (strictly bounded so snake_case_identifier & CJK_id_names are NEVER mangled)
  s = s.replace(
    /(^|[\s([{"'（【「])_(?!\s|_)([^\n_]+?)(?<!\s)_(?=$|[\s.,;:!?)\]}"'）】」。，；！？])/g,
    "$1<em>$2</em>",
  );

  return restoreMarkdownTokens(s, tokens);
}

function trimBareUrlSuffix(rawCandidate) {
  let url = rawCandidate;
  let suffix = "";
  const countChar = (str, ch) => {
    let n = 0;
    for (let i = 0; i < str.length; i++) {
      if (str[i] === ch) n++;
    }
    return n;
  };
  while (url.length > 0) {
    const last = url[url.length - 1];
    if (/[.,;:!?~]/.test(last)) {
      suffix = last + suffix;
      url = url.slice(0, -1);
      continue;
    }
    if (last === ")" && countChar(url, ")") > countChar(url, "(")) {
      suffix = last + suffix;
      url = url.slice(0, -1);
      continue;
    }
    if (last === "]" && countChar(url, "]") > countChar(url, "[")) {
      suffix = last + suffix;
      url = url.slice(0, -1);
      continue;
    }
    if (last === "}" && countChar(url, "}") > countChar(url, "{")) {
      suffix = last + suffix;
      url = url.slice(0, -1);
      continue;
    }
    break;
  }
  return { url, suffix };
}

function renderSafeInlineMarkdown(rawLine, { allowBrTag = false, allowHtmlWhitelist = true, sharedTokens = null } = {}) {
  const input = sharedTokens ? String(rawLine ?? "") : String(rawLine ?? "").replace(/\u0000/g, "");
  if (!input) return "";

  const tokens = sharedTokens || [];
  const stash = (html) => {
    const id = tokens.length;
    tokens.push(html);
    return `\u0000T${id}\u0000`;
  };

  // 1. Extract multi-backtick inline code spans first (immune to all subsequent rules)
  let s = "";
  for (let i = 0; i < input.length; i++) {
    if (input[i] === "`") {
      let run = 0;
      while (i + run < input.length && input[i + run] === "`") run++;
      const end = findMatchingCodeSpanEnd(input, i + run, run);
      if (end !== -1) {
        let code = input.slice(i + run, end);
        if (code.length >= 2 && code.startsWith(" ") && code.endsWith(" ") && code.trim().length > 0) {
          code = code.slice(1, -1);
        }
        s += stash(`<code>${esc(code)}</code>`);
        i = end + run - 1;
        continue;
      }
      s += input.slice(i, i + run);
      i += run - 1;
      continue;
    }
    s += input[i];
  }

  // 2. Whitelist safe inline tags (<br>, <font color="...">, <u>) — reject all unsafe attrs/tags
  if (allowBrTag) {
    s = s.replace(/<br\s*\/?>/gi, () => stash("<br />"));
  }
  if (allowHtmlWhitelist) {
    s = s.replace(
      /<font\s+color\s*=\s*(?:"([^"<>]{1,32})"|'([^'<>]{1,32})'|([#a-zA-Z0-9_-]{1,32}))\s*>([\s\S]*?)<\/font>/gi,
      (full, c1, c2, c3, inner) => {
        const safeColor = sanitizeMarkdownColor(c1 || c2 || c3 || "");
        if (!safeColor) return full;
        const innerHtml = renderSafeInlineMarkdown(inner, {
          allowBrTag,
          allowHtmlWhitelist: false,
          sharedTokens: tokens,
        });
        return stash(`<span class="md-font-color" style="color:${esc(safeColor)}">${innerHtml}</span>`);
      },
    );
    s = s.replace(/<u>([\s\S]*?)<\/u>/gi, (_full, inner) => {
      const innerHtml = renderSafeInlineMarkdown(inner, {
        allowBrTag,
        allowHtmlWhitelist: false,
        sharedTokens: tokens,
      });
      return stash(`<u>${innerHtml}</u>`);
    });
  }

  // 3. Scan Markdown images & links with balanced brackets/parens (stashed before bare URL matching)
  let scanned = "";
  for (let i = 0; i < s.length; i++) {
    // 3a. Linked image: [![alt](imgUrl)](linkUrl)
    if (s[i] === "[" && s[i + 1] === "!" && s[i + 2] === "[") {
      const altEnd = findBalancedBracketClose(s, i + 2);
      if (altEnd !== -1 && s[altEnd + 1] === "(") {
        const imgDest = parseBalancedParenDest(s, altEnd + 1);
        if (imgDest && s[imgDest.endIdx + 1] === "]" && s[imgDest.endIdx + 2] === "(") {
          const linkDest = parseBalancedParenDest(s, imgDest.endIdx + 2);
          if (linkDest) {
            const alt = restoreMarkdownTokens(s.slice(i + 3, altEnd), tokens).trim();
            const imgUrl = unescapeMarkdownUrl(imgDest.rawDest);
            const linkUrl = unescapeMarkdownUrl(linkDest.rawDest);
            if (isSafeHttpUrl(imgUrl) && isSafeHttpUrl(linkUrl)) {
              scanned += stash(
                `<a class="md-img-link" href="${esc(linkUrl)}" target="_blank" rel="noopener" data-wb-open-url="${esc(linkUrl)}"><img class="md-img" src="${esc(imgUrl)}" alt="${esc(alt || "图片")}" loading="lazy" /></a>`,
              );
              i = linkDest.endIdx;
              continue;
            }
          }
        }
      }
    }

    // 3b. Standalone image: ![alt](imgUrl)
    if (s[i] === "!" && s[i + 1] === "[") {
      const altEnd = findBalancedBracketClose(s, i + 1);
      if (altEnd !== -1 && s[altEnd + 1] === "(") {
        const imgDest = parseBalancedParenDest(s, altEnd + 1);
        if (imgDest) {
          const alt = restoreMarkdownTokens(s.slice(i + 2, altEnd), tokens).trim();
          const imgUrl = unescapeMarkdownUrl(imgDest.rawDest);
          if (isSafeHttpUrl(imgUrl)) {
            scanned += stash(`<img class="md-img" src="${esc(imgUrl)}" alt="${esc(alt || "图片")}" loading="lazy" />`);
            i = imgDest.endIdx;
            continue;
          }
          // Unsafe image URI (e.g. javascript:/data:): drop URI safely, keep plain alt text
          if (/^(?:javascript|vbscript|data):/i.test(imgUrl)) {
            scanned += stash(esc(alt || ""));
            i = imgDest.endIdx;
            continue;
          }
        }
      }
    }

    // 3c. Markdown links: [label](dest)
    if (s[i] === "[") {
      const labelEnd = findBalancedBracketClose(s, i);
      if (labelEnd !== -1 && s[labelEnd + 1] === "(") {
        const destParsed = parseBalancedParenDest(s, labelEnd + 1);
        if (destParsed) {
          const rawLabel = s.slice(i + 1, labelEnd);
          const dest = unescapeMarkdownUrl(destParsed.rawDest);

          if (isSafeHttpUrl(dest)) {
            const labelHtml = formatSafeMarkdownTextSpans(rawLabel, tokens);
            scanned += stash(
              `<a href="${esc(dest)}" target="_blank" rel="noopener" data-wb-open-url="${esc(dest)}">${labelHtml}</a>`,
            );
            i = destParsed.endIdx;
            continue;
          }
          if (isSafeFileUrl(dest)) {
            const labelHtml = formatSafeMarkdownTextSpans(rawLabel, tokens);
            scanned += stash(
              `<code class="md-file-ref is-clickable" data-wb-open-file="${esc(dest)}" title="在右侧工作台打开：${esc(dest)}">${labelHtml}</code>`,
            );
            i = destParsed.endIdx;
            continue;
          }
          if (/^[a-z][a-z0-9+.-]*:\/\/mention\b/i.test(dest)) {
            const plainLabel = restoreMarkdownTokens(rawLabel, tokens).trim();
            const mentionLabel = plainLabel ? (plainLabel.startsWith("@") ? plainLabel : `@${plainLabel}`) : "@成员";
            scanned += stash(`<span class="md-channel-mention" title="成员提及">${esc(mentionLabel)}</span>`);
            i = destParsed.endIdx;
            continue;
          }
          if (/^(?:channel|im|app):\/\//i.test(dest)) {
            const labelHtml = formatSafeMarkdownTextSpans(rawLabel, tokens);
            scanned += stash(`<span class="md-channel-action" title="应用内链接">${labelHtml}</span>`);
            i = destParsed.endIdx;
            continue;
          }
          if (/^(?:javascript|vbscript|data):/i.test(dest)) {
            const labelHtml = formatSafeMarkdownTextSpans(rawLabel, tokens);
            scanned += stash(labelHtml);
            i = destParsed.endIdx;
            continue;
          }
        }
      }
    }

    scanned += s[i];
  }

  // 4. Auto-link bare http(s):// URLs (all code spans / images / links are already stashed -> zero nested <a>)
  scanned = scanned.replace(
    /(^|[^A-Za-z0-9])(https?:\/\/[^\s<>"'\u0000\u2018-\u201D\u3000-\u303F\uFF00-\uFFEF]+)/g,
    (full, prefix, rawUrl) => {
      const { url, suffix } = trimBareUrlSuffix(rawUrl);
      const cleanUrl = unescapeMarkdownUrl(url);
      if (!isSafeHttpUrl(cleanUrl)) return full;
      return `${prefix}${stash(`<a href="${esc(cleanUrl)}" target="_blank" rel="noopener" data-wb-open-url="${esc(cleanUrl)}">${esc(cleanUrl)}</a>`)}${suffix}`;
    },
  );

  // 5. Format remaining text spans (escapes, bold, strike, safe italic) & restore placeholders
  return formatSafeMarkdownTextSpans(scanned, tokens);
}

function measureMarkdownIndent(ws) {
  let n = 0;
  for (let i = 0; i < ws.length; i++) {
    n += ws[i] === "\t" ? 4 : 1;
  }
  return n;
}

function renderSafeMarkdownBlocks(lines, depth = 0) {
  const out = [];
  const listStack = []; // { tag: "ul" | "ol", indent: number, liOpen: boolean }
  let para = [];

  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${para.map((l) => renderSafeInlineMarkdown(l)).join("<br />")}</p>`);
      para = [];
    }
  };

  const closeAllLists = () => {
    while (listStack.length > 0) {
      const top = listStack.pop();
      if (top.liOpen) out.push("</li>");
      out.push(`</${top.tag}>`);
    }
  };

  const pushListItem = (tag, indent, content) => {
    flushPara();
    if (listStack.length === 0) {
      out.push(`<${tag}>`);
      listStack.push({ tag, indent, liOpen: false });
    } else {
      let top = listStack[listStack.length - 1];
      if (indent >= top.indent + 2 && top.liOpen && listStack.length < 4) {
        out.push(`<${tag}>`);
        listStack.push({ tag, indent, liOpen: false });
      } else {
        while (listStack.length > 1 && indent < listStack[listStack.length - 1].indent) {
          const popped = listStack.pop();
          if (popped.liOpen) out.push("</li>");
          out.push(`</${popped.tag}>`);
        }
        top = listStack[listStack.length - 1];
        if (top.tag !== tag) {
          if (top.liOpen) out.push("</li>");
          out.push(`</${top.tag}>`);
          listStack.pop();
          out.push(`<${tag}>`);
          listStack.push({ tag, indent, liOpen: false });
        } else if (top.liOpen) {
          out.push("</li>");
          top.liOpen = false;
        }
      }
    }
    const curTop = listStack[listStack.length - 1];
    out.push(`<li>${renderSafeInlineMarkdown(content)}`);
    curTop.liOpen = true;
  };

  const isFenceStart = (line) => {
    const m = line.match(/^\s{0,3}(`{3,}|~{3,})([^\n]*)$/);
    if (!m) return null;
    const fence = m[1];
    const info = m[2].trim();
    if (fence[0] === "`" && info.includes("`")) return null;
    const rawLang = (info.split(/\s+/)[0] || "").trim();
    const lang = /^[a-zA-Z0-9_+#.-]+$/.test(rawLang) ? rawLang : "";
    return { char: fence[0], len: fence.length, lang };
  };

  const isHrLine = (line) => /^\s{0,3}(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/.test(line);
  const matchHeading = (line) => line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
  const matchBullet = (line) => line.match(/^([ \t]*)([-*+•])\s+(.+)$/);
  const matchOrdered = (line) => line.match(/^([ \t]*)(\d+)\.\s+(.+)$/);
  const matchQuote = (line) => line.match(/^\s*>\s?(.*)$/);

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    // 1. Fenced code block (``` / ```` / ~~~, supports unclosed fence fallback)
    const fence = isFenceStart(line);
    if (fence) {
      flushPara();
      closeAllLists();
      const closeRe = new RegExp(`^\\s{0,3}${fence.char === "~" ? "~" : "`"}{${fence.len},}\\s*$`);
      const codeLines = [];
      i++;
      while (i < lines.length && !closeRe.test(lines[i])) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && closeRe.test(lines[i])) i++;
      const langAttr = fence.lang ? ` data-lang="${esc(fence.lang)}"` : "";
      const codeCls = fence.lang ? ` class="lang-${esc(fence.lang)}"` : "";
      out.push(`<pre${langAttr}><code${codeCls}>${esc(codeLines.join("\n"))}</code></pre>`);
      continue;
    }

    // 2. Blank line
    if (!trimmed) {
      flushPara();
      closeAllLists();
      i++;
      continue;
    }

    // 3. Horizontal rule
    if (isHrLine(line)) {
      flushPara();
      closeAllLists();
      out.push('<hr class="md-hr" />');
      i++;
      continue;
    }

    // 4. GFM Markdown table: header row + separator row (+ optional body rows)
    if (
      i + 1 < lines.length &&
      !matchHeading(line) &&
      !matchBullet(line) &&
      !matchOrdered(line) &&
      !matchQuote(line) &&
      hasUnescapedPipe(line) &&
      hasUnescapedPipe(lines[i + 1])
    ) {
      const headerCells = splitMarkdownTableRow(line);
      const sepTrim = lines[i + 1].trim();
      const validColCount =
        headerCells &&
        (headerCells.length >= 2 ||
          (headerCells.length === 1 && trimmed.startsWith("|") && sepTrim.startsWith("|")));
      const aligns = validColCount ? parseMarkdownTableSeparator(lines[i + 1], headerCells.length) : null;
      if (aligns) {
        flushPara();
        closeAllLists();
        const colCount = headerCells.length;
        i += 2;
        const bodyRows = [];
        while (i < lines.length) {
          const rowLine = lines[i];
          const rowTrim = rowLine.trim();
          if (
            !rowTrim ||
            isFenceStart(rowLine) ||
            isHrLine(rowLine) ||
            matchHeading(rowLine) ||
            matchBullet(rowLine) ||
            matchOrdered(rowLine) ||
            matchQuote(rowLine) ||
            !hasUnescapedPipe(rowLine)
          ) {
            break;
          }
          const rowCells = splitMarkdownTableRow(rowLine);
          if (!rowCells || rowCells.length === 0) break;
          const normalized =
            rowCells.length === colCount
              ? rowCells
              : rowCells.length < colCount
                ? [...rowCells, ...Array(colCount - rowCells.length).fill("")]
                : [...rowCells.slice(0, colCount - 1), rowCells.slice(colCount - 1).join(" | ")];
          bodyRows.push(normalized);
          i++;
        }

        const thHtml = headerCells
          .map((cell, idx) => {
            const cls = aligns[idx] ? ` class="md-align-${aligns[idx]}"` : "";
            return `<th${cls}>${renderSafeInlineMarkdown(cell, { allowBrTag: true })}</th>`;
          })
          .join("");
        const tbodyHtml = bodyRows.length
          ? `<tbody>${bodyRows
              .map(
                (row) =>
                  `<tr>${row
                    .map((cell, idx) => {
                      const cls = aligns[idx] ? ` class="md-align-${aligns[idx]}"` : "";
                      return `<td${cls}>${renderSafeInlineMarkdown(cell, { allowBrTag: true })}</td>`;
                    })
                    .join("")}</tr>`,
              )
              .join("")}</tbody>`
          : "";
        out.push(`<div class="md-table-wrap"><table><thead><tr>${thHtml}</tr></thead>${tbodyHtml}</table></div>`);
        continue;
      }
    }

    // 5. Heading (supports optional leading indentation like ` ##### ...` or `###### ...`)
    const heading = matchHeading(line);
    if (heading) {
      flushPara();
      closeAllLists();
      const rawLvl = heading[1].length;
      const lvl = rawLvl >= 4 ? 4 : rawLvl;
      const tag = lvl === 1 ? "h2" : lvl === 2 ? "h3" : "h4";
      out.push(`<${tag} class="md-h md-h${lvl}">${renderSafeInlineMarkdown(heading[2])}</${tag}>`);
      i++;
      continue;
    }

    // 6. Blockquote
    const quoteMatch = matchQuote(line);
    if (quoteMatch) {
      flushPara();
      closeAllLists();
      const quoteLines = [];
      while (i < lines.length) {
        const qm = matchQuote(lines[i]);
        if (!qm) break;
        quoteLines.push(qm[1]);
        i++;
      }
      const innerHtml =
        depth < 3
          ? renderSafeMarkdownBlocks(quoteLines, depth + 1)
          : quoteLines.map((ql) => `<p>${renderSafeInlineMarkdown(ql)}</p>`).join("");
      out.push(`<blockquote class="md-quote">${innerHtml}</blockquote>`);
      continue;
    }

    // 7. Unordered list (-, *, +, •) with indentation nesting
    const bullet = matchBullet(line);
    if (bullet) {
      pushListItem("ul", measureMarkdownIndent(bullet[1]), bullet[3]);
      i++;
      continue;
    }

    // 8. Ordered list (1. ) with indentation nesting
    const ordered = matchOrdered(line);
    if (ordered) {
      pushListItem("ol", measureMarkdownIndent(ordered[1]), ordered[3]);
      i++;
      continue;
    }

    // 9. Plain paragraph line
    closeAllLists();
    para.push(line);
    i++;
  }

  flushPara();
  closeAllLists();
  return out.join("");
}

const _MD_CACHE_MAX_ENTRIES = 500;
const _MD_CACHE_MAX_CHARS = 4 * 1024 * 1024;
const _MD_CACHE_MAX_ITEM_CHARS = 65536;
const _mdLru = { entries: Object.create(null), head: null, tail: null, count: 0, chars: 0 };

function _mdLruTouch(node) {
  if (_mdLru.head === node) return;
  if (node.prev) node.prev.next = node.next;
  if (node.next) node.next.prev = node.prev;
  if (_mdLru.tail === node) _mdLru.tail = node.prev;
  node.prev = null;
  node.next = _mdLru.head;
  if (_mdLru.head) _mdLru.head.prev = node;
  _mdLru.head = node;
  if (!_mdLru.tail) _mdLru.tail = node;
}

function _mdLruSet(key, value) {
  const size = key.length + value.length;
  if (size > _MD_CACHE_MAX_ITEM_CHARS * 3) return;
  const existing = _mdLru.entries[key];
  if (existing) {
    _mdLru.chars += size - existing.size;
    existing.v = value;
    existing.size = size;
    _mdLruTouch(existing);
  } else {
    const node = { k: key, v: value, size, prev: null, next: _mdLru.head };
    if (_mdLru.head) _mdLru.head.prev = node;
    _mdLru.head = node;
    if (!_mdLru.tail) _mdLru.tail = node;
    _mdLru.entries[key] = node;
    _mdLru.count++;
    _mdLru.chars += size;
  }
  while ((_mdLru.count > _MD_CACHE_MAX_ENTRIES || _mdLru.chars > _MD_CACHE_MAX_CHARS) && _mdLru.tail) {
    const victim = _mdLru.tail;
    _mdLru.tail = victim.prev;
    if (_mdLru.tail) _mdLru.tail.next = null;
    else _mdLru.head = null;
    victim.prev = null;
    victim.next = null;
    delete _mdLru.entries[victim.k];
    _mdLru.count--;
    _mdLru.chars -= victim.size;
  }
}

function getMarkdownCacheStats() {
  return { count: _mdLru.count, chars: _mdLru.chars, maxEntries: _MD_CACHE_MAX_ENTRIES };
}

function renderSafeMarkdown(rawText) {
  const input = typeof rawText === "string" ? rawText : String(rawText ?? "");
  if (!input) return "";
  const needsNorm = input.indexOf("\r") !== -1 || input.indexOf("\u0000") !== -1;
  const raw = needsNorm ? input.replace(/\r\n?/g, "\n").replace(/\u0000/g, "") : input;
  if (raw.length <= _MD_CACHE_MAX_ITEM_CHARS) {
    const hit = _mdLru.entries[raw];
    if (hit !== undefined) {
      _mdLruTouch(hit);
      return hit.v;
    }
    if (!raw.trim()) return "";
    const html = renderSafeMarkdownBlocks(raw.split("\n"), 0);
    _mdLruSet(raw, html);
    return html;
  }
  if (!raw.trim()) return "";
  return renderSafeMarkdownBlocks(raw.split("\n"), 0);
}

const _plainSummaryCache = Object.create(null);
const _plainSummaryCacheKeys = [];
const _PLAIN_SUMMARY_CACHE_MAX = 400;

function extractPlainSummaryText(rawText, { actions = null, workLog = null, maxLen = 210 } = {}) {
  const input = typeof rawText === "string" ? rawText : String(rawText ?? "");
  const raw = input.indexOf("\r") !== -1 ? input.replace(/\r\n/g, "\n") : input;
  const canCache = raw.length > 0 && raw.length <= 32768;
  const cacheKey = canCache ? `${maxLen}\u0000${raw}` : "";
  if (canCache && _plainSummaryCache[cacheKey] !== undefined) {
    return _plainSummaryCache[cacheKey];
  }
  const strippedCode = raw.replace(/```[\s\S]*?```/g, "\n");
  const lines = strippedCode
    .split("\n")
    .map((line) => {
      let t = line.trim();
      if (!t) return "";
      if (/^(?:-{3,}|\*{3,}|_{3,}|={3,})$/.test(t)) return "";
      // Skip Markdown table separator lines like | --- | :---: |
      if (/^\|?[\s:|-]+\|?$/.test(t) && t.includes("-")) return "";
      t = t.replace(/^#{1,6}\s+/, "");
      t = t.replace(/^>\s*/, "");
      t = t.replace(/^[-*+•]\s+/, "");
      t = t.replace(/^\d+\.\s+/, "");
      t = t.replace(/\[!\[[^\]]*\]\([^)\s]+\)\]\([^)\s]+\)/g, "");
      t = t.replace(/!\[([^\]]*)\]\([^)\s]+\)/g, "$1");
      t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, "$1");
      t = t.replace(/`([^`]+)`/g, "$1");
      t = t.replace(/\*\*([^*]+)\*\*/g, "$1");
      t = t.replace(/__([^_]+)__/g, "$1");
      t = t.replace(/~~([^~]+)~~/g, "$1");
      if (t.includes("|")) {
        t = t
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim())
          .filter(Boolean)
          .join(" · ");
      }
      return t.replace(/\s+/g, " ").trim();
    })
    .filter(Boolean);

  const cleanSeg = (seg) => String(seg || "").replace(/[：:；;·•,，]+\s*$/, "").trim();
  let summary = "";
  let usedTextOnly = false;
  if (lines.length >= 2 && lines[0].length <= 16 && !/[。！？.!?]$/.test(lines[0])) {
    const first = cleanSeg(lines[0]);
    const rest = lines.slice(1, 4).map(cleanSeg).filter(Boolean);
    summary = first && rest.length ? `${first}：${rest.join(" · ")}` : rest.join(" · ") || first;
    usedTextOnly = true;
  } else if (lines.length > 0) {
    summary = lines.slice(0, 3).map(cleanSeg).filter(Boolean).join(" · ");
    usedTextOnly = true;
  } else if (/```/.test(raw)) {
    summary = "包含代码片段输出";
    usedTextOnly = true;
  } else if (Array.isArray(actions) && actions.length) {
    summary = actions
      .map((a) => a.summary || a.label || a.type)
      .filter(Boolean)
      .slice(0, 2)
      .join(" · ");
  } else if (Array.isArray(workLog) && workLog.length) {
    const toolCount = workLog.filter((e) => e && e.kind === "tool").length;
    const thinkCount = workLog.filter((e) => e && e.kind === "thinking").length;
    summary = toolCount > 0 ? `已完成 ${toolCount} 次工具调用` : `已完成 ${thinkCount} 次思考分析`;
  }

  summary = summary.replace(/\s+/g, " ").trim();
  if (!summary) return "已完成处理，点击展开查看详情";
  const result = summary.length > maxLen ? `${summary.slice(0, maxLen - 1).trimEnd()}…` : summary;
  if (canCache && usedTextOnly) {
    if (_plainSummaryCache[cacheKey] === undefined) {
      _plainSummaryCacheKeys.push(cacheKey);
      if (_plainSummaryCacheKeys.length > _PLAIN_SUMMARY_CACHE_MAX) {
        const oldKey = _plainSummaryCacheKeys.shift();
        delete _plainSummaryCache[oldKey];
      }
    }
    _plainSummaryCache[cacheKey] = result;
  }
  return result;
}

let toastTimer = null;
let authRedirecting = false;
let pageUnloading = false;
window.addEventListener("beforeunload", () => {
  pageUnloading = true;
});

function redirectToLogin() {
  if (authRedirecting) return;
  authRedirecting = true;
  if (location.pathname === "/login") return;
  const next = `${location.pathname || "/"}${location.search || ""}`;
  location.replace(`/login?next=${encodeURIComponent(next)}`);
}

function normalizeToastMessage(msg) {
  if (msg == null) return "";
  if (typeof msg === "string") return msg;
  if (msg instanceof Error) return msg.message || msg.name || "";
  if (typeof msg === "object") {
    const extracted = msg.message ?? msg.error ?? msg.reason ?? msg.detail;
    if (typeof extracted === "string" && extracted.trim()) return extracted;
    if (extracted instanceof Error) return extracted.message || extracted.name || "";
    if (
      extracted &&
      typeof extracted === "object" &&
      typeof extracted.message === "string" &&
      extracted.message.trim()
    ) {
      return extracted.message;
    }
    if (typeof msg.code === "string" && msg.code.trim()) return msg.code;
    const hasCustomToString = typeof msg.toString === "function" && msg.toString !== Object.prototype.toString;
    if (hasCustomToString) {
      const customStr = String(msg).trim();
      if (customStr && customStr !== "[object Object]") return customStr;
    }
    try {
      const serialized = JSON.stringify(msg);
      if (serialized && serialized !== "{}" && serialized !== "[]") {
        return serialized.length > 160 ? `${serialized.slice(0, 157)}...` : serialized;
      }
    } catch {}
    return "";
  }
  return String(msg);
}

function showToast(msg, isError = false, opts = null) {
  if (authRedirecting) return;
  const text = normalizeToastMessage(msg).trim();
  if (!text) return;
  const el = document.getElementById("toast");
  if (!el) return;

  // Avoid being occluded by the native child WKWebView overlaid on the right workbench pane
  let avoidRightPx = "";
  let avoidMaxWidthPx = "";
  try {
    const nb = window.AgentWorkbench?.getNativeBrowserBounds?.();
    const vw = Number(window.innerWidth || 0);
    const vh = Number(window.innerHeight || 0);
    if (nb && nb.width >= 20 && nb.height >= 20 && vw > 0 && vh > 0) {
      const overlapsCorner = nb.right > vw - 360 && nb.bottom > vh - 120;
      if (overlapsCorner && nb.left > 180) {
        const shiftedRight = Math.max(22, Math.ceil(vw - nb.left) + 16);
        const maxSafeRight = Math.max(22, vw - 260);
        avoidRightPx = `${Math.min(shiftedRight, maxSafeRight)}px`;
        const clampedMaxW = Math.min(460, Math.max(180, Math.floor(nb.left - 32)));
        avoidMaxWidthPx = `${clampedMaxW}px`;
      }
    }
  } catch {}
  if (el.style) {
    el.style.right = avoidRightPx;
  }

  const action = opts && typeof opts === "object" && opts.action && typeof opts.action.onClick === "function"
    ? opts.action
    : null;

  if (action && typeof document.createElement === "function" && typeof el.appendChild === "function") {
    el.textContent = "";
    if (el.style) {
      el.style.display = "inline-flex";
      el.style.alignItems = "center";
      el.style.gap = "10px";
      el.style.maxWidth = avoidMaxWidthPx || "min(460px, calc(100vw - 44px))";
      el.style.overflow = "";
      el.style.textOverflow = "";
      el.style.whiteSpace = "";
    }

    const textSpan = document.createElement("span");
    textSpan.textContent = text;
    if (textSpan.style) {
      textSpan.style.overflow = "hidden";
      textSpan.style.textOverflow = "ellipsis";
      textSpan.style.whiteSpace = "nowrap";
    }
    el.appendChild(textSpan);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = String(action.label || "查看").trim() || "查看";
    if (btn.style) {
      btn.style.background = "transparent";
      btn.style.border = "none";
      btn.style.padding = "0";
      btn.style.margin = "0";
      btn.style.color = "inherit";
      btn.style.font = "inherit";
      btn.style.fontWeight = "500";
      btn.style.textDecoration = "underline";
      btn.style.textUnderlineOffset = "2px";
      btn.style.opacity = "0.86";
      btn.style.cursor = "pointer";
      btn.style.flexShrink = "0";
    }
    btn.addEventListener?.("mouseenter", () => { if (btn.style) btn.style.opacity = "1"; });
    btn.addEventListener?.("mouseleave", () => { if (btn.style) btn.style.opacity = "0.86"; });
    btn.addEventListener?.("click", (ev) => {
      ev?.stopPropagation?.();
      try {
        action.onClick();
      } catch {}
      clearTimeout(toastTimer);
      el.classList.add("hidden");
    });
    el.appendChild(btn);
  } else {
    if (el.style) {
      el.style.display = "";
      el.style.alignItems = "";
      el.style.gap = "";
      el.style.maxWidth = avoidMaxWidthPx;
      el.style.overflow = avoidMaxWidthPx ? "hidden" : "";
      el.style.textOverflow = avoidMaxWidthPx ? "ellipsis" : "";
      el.style.whiteSpace = avoidMaxWidthPx ? "nowrap" : "";
    }
    el.textContent = text;
  }

  el.classList.toggle("error", Boolean(isError));
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  const customDuration = opts && typeof opts === "object" && Number.isFinite(Number(opts.duration))
    ? Math.max(1200, Math.min(12000, Number(opts.duration)))
    : null;
  const duration = customDuration ?? (isError ? 4200 : action ? 5000 : 2600);
  toastTimer = setTimeout(() => el.classList.add("hidden"), duration);
}

async function api(url, opts = {}) {
  const isFormData = typeof FormData !== "undefined" && opts.body instanceof FormData;
  const baseHeaders = isFormData
    ? { "X-Requested-With": "fetch" }
    : { "Content-Type": "application/json", "X-Requested-With": "fetch" };
  const mergedHeaders = { ...baseHeaders, ...(opts.headers || {}), "X-Requested-With": "fetch" };
  const resp = await fetch(url, {
    ...opts,
    headers: mergedHeaders,
  });
  if (resp.status === 401) {
    redirectToLogin();
    const err = new Error("Unauthorized");
    err.status = 401;
    err.isAuthError = true;
    throw err;
  }
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    const err = new Error(data.error || `HTTP ${resp.status}`);
    err.status = resp.status;
    err.data = data;
    throw err;
  }
  return data;
}

function isMobileViewport() {
  return typeof window.matchMedia === "function" && window.matchMedia("(max-width: 900px)").matches;
}

function isMobileTouchDevice() {
  return (
    typeof window.matchMedia === "function" &&
    window.matchMedia("(hover: none) and (pointer: coarse)").matches
  );
}

function isLoopbackHost() {
  const host = String(location.hostname || "").toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function isNativeDesktopApp() {
  return Boolean(window.__WORKBENCH_NATIVE_BROWSER__ && window.webkit?.messageHandlers?.nativeBrowser);
}

function isRemoteOrMobileClient() {
  const uaMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
  return !isLoopbackHost() || isMobileViewport() || isMobileTouchDevice() || uaMobile;
}

function openMobileDrawer() {
  if (!isMobileViewport()) return;
  state.mobileDrawerOpen = true;
  document.querySelector(".app-shell")?.classList.add("mobile-drawer-open");
  document.querySelector(".sidebar")?.classList.add("mobile-drawer-open");
  document.getElementById("sidebarBackdrop")?.classList.remove("hidden");
  document.querySelectorAll("[data-mobile-nav-toggle]").forEach((btn) => {
    btn.setAttribute("aria-expanded", "true");
  });
}

function closeMobileDrawer() {
  if (!state.mobileDrawerOpen && !document.querySelector(".app-shell.mobile-drawer-open")) return;
  state.mobileDrawerOpen = false;
  document.querySelector(".app-shell")?.classList.remove("mobile-drawer-open");
  document.querySelector(".sidebar")?.classList.remove("mobile-drawer-open");
  document.getElementById("sidebarBackdrop")?.classList.add("hidden");
  document.querySelectorAll("[data-mobile-nav-toggle]").forEach((btn) => {
    btn.setAttribute("aria-expanded", "false");
  });
  flushPendingMobileChromeResync();
}

function toggleMobileDrawer() {
  if (state.mobileDrawerOpen) closeMobileDrawer();
  else openMobileDrawer();
}

function getMobileNavBadgeInfo() {
  let unreadCount = 0;
  let hasBusy = false;
  for (const c of state.chats) {
    if (c.status === "archived") continue;
    const isCurrent = state.activeView?.kind === "chat" && state.activeView.id === c.id;
    if (!isCurrent && c.unreadCount > 0) unreadCount += Number(c.unreadCount) || 0;
    if (!isCurrent && (c.busy || normalizeChatRecovery(c))) hasBusy = true;
  }
  for (const ar of state.autoReplyChats) {
    const isCurrent = state.activeView?.kind === "autoreply" && state.activeView.id === ar.sessionId;
    if (!isCurrent && ar.processingCount > 0) hasBusy = true;
  }
  return { unreadCount, hasBusy };
}

function renderMobileNavBtnHtml() {
  const { unreadCount, hasBusy } = getMobileNavBadgeInfo();
  const badgeCls = unreadCount > 0 ? "" : hasBusy ? "is-dot" : "hidden";
  const badgeText = unreadCount > 99 ? "99+" : unreadCount > 0 ? String(unreadCount) : "";
  return `<button type="button" class="mobile-nav-btn" data-mobile-nav-toggle aria-label="打开对话列表" aria-expanded="${state.mobileDrawerOpen ? "true" : "false"}">${SVG.menu}<span class="mobile-nav-badge ${badgeCls}" data-mobile-nav-badge>${badgeText}</span></button>`;
}

function syncMobileNavBadges() {
  const { unreadCount, hasBusy } = getMobileNavBadgeInfo();
  const badgeText = unreadCount > 99 ? "99+" : unreadCount > 0 ? String(unreadCount) : "";
  document.querySelectorAll("[data-mobile-nav-badge]").forEach((el) => {
    el.classList.toggle("hidden", unreadCount <= 0 && !hasBusy);
    el.classList.toggle("is-dot", unreadCount <= 0 && hasBusy);
    el.textContent = badgeText;
  });
}

async function copyTextWithFallback(text) {
  const str = String(text || "");
  if (!str) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = str;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.top = "-9999px";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, str.length);
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    if (ok) return true;
  } catch {}
  try {
    if (navigator.clipboard) {
      await navigator.clipboard.writeText(str);
      return true;
    }
  } catch {}
  return false;
}

function reasonText(reason) {
  if (!reason) return "";
  return REASON_LABELS[reason] || reason;
}

function statusTag(entry) {
  switch (entry.status) {
    case "replied": return '<span class="tag tag-green">已回复</span>';
    case "escalated":
      return entry.collabAction === "reuse"
        ? '<span class="tag tag-green">已复用协作群</span>'
        : '<span class="tag tag-green">已拉起协作群</span>';
    case "processing": return '<span class="tag tag-blue">处理中</span>';
    case "paused": return '<span class="tag tag-amber">已暂停</span>';
    case "no_reply": return '<span class="tag">NO_REPLY</span>';
    case "error": return '<span class="tag tag-red">报错</span>';
    case "dry_run": return '<span class="tag">Dry-Run</span>';
    default: return '<span class="tag">已跳过</span>';
  }
}

function renderStatusIndicator(busy, dotColor) {
  if (busy) return '<span class="status-dot is-running"></span>';
  const color = String(dotColor || "").trim();
  if (!color || color === "green" || color === "gray") return "";
  return `<span class="status-dot ${color}"></span>`;
}

function mrStatusDotColor(task) {
  switch (task?.status) {
    case "merged": return "green";
    case "reviewing":
    case "fixing":
    case "preparing":
    case "merging": return "blue";
    case "paused": return "amber";
    case "failed": return "red";
    default: return "";
  }
}

function mrStatusText(status) {
  const map = {
    merged: "已合并",
    reviewing: "评审中",
    fixing: "修复中",
    preparing: "准备中",
    merging: "合并中",
    queued: "排队中",
    paused: "已暂停",
    closed: "已关闭",
    failed: "异常",
  };
  return map[status] || status || "";
}

function mrStatusTag(status) {
  const label = mrStatusText(status);
  if (status === "merged" || status === "merging") return `<span class="tag tag-green">${esc(label)}</span>`;
  if (status === "reviewing" || status === "fixing" || status === "preparing") return `<span class="tag tag-blue">${esc(label)}</span>`;
  if (status === "paused") return `<span class="tag tag-amber">${esc(label)}</span>`;
  if (status === "failed") return `<span class="tag tag-red">${esc(label)}</span>`;
  return `<span class="tag">${esc(label)}</span>`;
}

function subtaskDotColor(task) {
  if (task?.status === "done") return "green";
  if (task?.status === "failed") return "red";
  if (task?.status === "running") return "blue";
  return "";
}

function subtaskStatusTag(status, busy) {
  if (busy || status === "running") return '<span class="tag tag-blue">运行中</span>';
  if (status === "done") return '<span class="tag tag-green">已完成</span>';
  if (status === "failed") return '<span class="tag tag-red">异常</span>';
  return '<span class="tag">待命</span>';
}

function autoReplyDotColor(chat) {
  if (chat.errorCount > 0) return "red";
  if (chat.humanCooldownActive || chat.pausedCount > 0) return "amber";
  return "";
}

function categoryLabel(cat) {
  if (cat === "mr") return "MR 评审";
  if (cat === "autoreply") return "自动回复";
  if (cat === "task" || cat === "subtask") return "通用子任务";
  return cat || "系统";
}

function milestoneDotClass(level) {
  if (level === "success") return "green";
  if (level === "warn") return "amber";
  if (level === "error") return "red";
  return "blue";
}

function getLatestDiffStatsForTask(task) {
  if (task?.runtime?.diffStats) return task.runtime.diffStats;
  const tl = task?.timeline || [];
  for (let i = tl.length - 1; i >= 0; i--) {
    if (tl[i]?.meta?.diffStats) return tl[i].meta.diffStats;
  }
  const trace = task?.conversationId ? state.conversationTraces.get(task.conversationId) : null;
  if (trace?.found && trace.turns?.length) {
    let added = 0;
    let removed = 0;
    for (const t of trace.turns) {
      if (t.diffStats) {
        added += t.diffStats.added || 0;
        removed += t.diffStats.removed || 0;
      }
    }
    if (added > 0 || removed > 0) return { added, removed };
  }
  return null;
}

// ==================== T3 Code Signature WorkLog Renderer ====================

function toolIconSvg(entry) {
  const verb = entry.verb || "";
  const name = entry.toolName || "";
  if (verb === "Ran" || verb === "Running" || name === "run_command") return SVG.terminal;
  if (verb === "Read" || name === "read_file" || name === "view_file") return SVG.file;
  if (verb === "Edited" || verb === "Wrote" || name.includes("edit") || name.includes("write") || name.includes("replace")) return SVG.edit;
  if (verb === "Searched" || name.includes("grep") || name.includes("find") || name.includes("search")) return SVG.search;
  if (verb === "Listed" || name === "list_dir") return SVG.folder;
  return SVG.tool;
}

function hasWorkRowDetails(entry) {
  if (!entry) return false;
  if (entry.kind === "thinking") return Boolean(entry.text && entry.text.trim());
  return Boolean(
    (Array.isArray(entry.diffLines) && entry.diffLines.length > 0) ||
    (entry.outputPreview && entry.outputPreview.trim()) ||
    (entry.paramsPreview && entry.paramsPreview.trim()),
  );
}

function renderWorkRowDetails(entry) {
  if (entry.kind === "thinking") {
    return `<div class="thinking-body">${esc(entry.text || "")}</div>`;
  }
  const hasDiff = Array.isArray(entry.diffLines) && entry.diffLines.length > 0;
  const hasOut = Boolean(entry.outputPreview && entry.outputPreview.trim());
  const hasParams = Boolean(entry.paramsPreview && entry.paramsPreview.trim());
  if (!hasDiff && !hasOut && !hasParams) return "";

  const headRight = [
    renderDiffStatHtml(entry.diffStats),
    entry.exitCode !== null && entry.exitCode !== undefined
      ? `<span class="tag ${entry.exitCode === 0 ? "tag-green" : "tag-red"}">exit ${entry.exitCode}</span>`
      : "",
    entry.durationMs ? `<span>${fmtDuration(entry.durationMs)}</span>` : "",
  ]
    .filter(Boolean)
    .join(" ");

  let body = "";
  if (hasDiff) {
    body += `<div class="diff-wrap">${entry.diffLines
      .map((l) => `<span class="diff-line ${esc(l.type || "ctx")}">${esc(l.text || "")}</span>`)
      .join("")}</div>`;
  }
  if (hasOut) {
    body += `<pre class="tool-panel-code">${esc(entry.outputPreview)}</pre>`;
  } else if (!hasDiff && hasParams) {
    body += `<pre class="tool-panel-code">${esc(entry.paramsPreview)}</pre>`;
  }

  const openPath =
    entry.rawPath ||
    (["Read", "Edited", "Wrote"].includes(entry.verb) && entry.target && !/\s/.test(entry.target) ? entry.target : "");
  const openBtnHtml = openPath
    ? `<button type="button" class="gc-act-btn" data-wb-open-file="${esc(openPath)}" title="在右侧工作台预览：${esc(openPath)}">预览</button>`
    : "";

  return `
    <div class="tool-panel">
      <div class="tool-panel-head">
        <span class="truncate">${esc(entry.toolName || "tool")} · ${esc(entry.target || "")}</span>
        <span style="display:inline-flex;align-items:center;gap:6px;flex-shrink:0">${openBtnHtml}${headRight}</span>
      </div>
      ${body}
    </div>`;
}

const _wlGroupLazyStore = typeof Map === "function" ? new Map() : null;
const _wlRowLazyStore = typeof Map === "function" ? new Map() : null;
const _WL_GROUP_LAZY_MAX = 800;
const _WL_ROW_LAZY_MAX = 4000;

function _wlStoreSet(map, key, val, maxSize) {
  if (!map) return;
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  if (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

function purgeWorkLogLazyCachesForPrefix(prefix) {
  if (!prefix) return;
  if (_wlGroupLazyStore) {
    for (const k of _wlGroupLazyStore.keys()) {
      if (String(k).startsWith(prefix)) _wlGroupLazyStore.delete(k);
    }
  }
  if (_wlRowLazyStore) {
    for (const k of _wlRowLazyStore.keys()) {
      if (String(k).startsWith(prefix)) _wlRowLazyStore.delete(k);
    }
  }
}

function renderWorkLogRow(entry, rowKey, isOpen, { lazyDetails = false } = {}) {
  const isRunning = entry.state === "running";
  const isError = entry.state === "error";
  const hasDetails = hasWorkRowDetails(entry);
  const renderDetailsSlot = () => {
    if (!hasDetails) return "";
    if (lazyDetails && !isOpen && _wlRowLazyStore) {
      _wlStoreSet(_wlRowLazyStore, rowKey, entry, _WL_ROW_LAZY_MAX);
      return `<div class="wl-details" data-wl-lazy="${esc(rowKey)}"></div>`;
    }
    return `<div class="wl-details">${renderWorkRowDetails(entry)}</div>`;
  };

  if (entry.kind === "thinking") {
    const firstLine = String(entry.text || "").replace(/\s+/g, " ").trim().slice(0, 92);
    const iconHtml = `<span class="wl-icon">${SVG.brain}</span>`;
    const verbHtml = isRunning
      ? '<span class="wl-verb shimmer-text">实时思考</span>'
      : '<span class="wl-verb">思考过程</span>';
    const trailingParts = [];
    if (entry.thinkingTokens > 0) trailingParts.push(`<span>${entry.thinkingTokens} tok</span>`);
    if (entry.durationMs > 0) trailingParts.push(`<span>${fmtDuration(entry.durationMs)}</span>`);
    if (hasDetails) trailingParts.push(SVG.chevronRight);

    return `
      <div class="wl-row ${isOpen && hasDetails ? "open" : ""}" data-wl-row="${esc(rowKey)}">
        <button type="button" class="wl-line ${hasDetails ? "" : "static"}" ${hasDetails ? `data-toggle-workrow="${esc(rowKey)}"` : ""}>
          ${iconHtml}
          <span class="wl-label">
            ${verbHtml}
            ${firstLine ? `<span class="wl-target">${esc(firstLine)}</span>` : ""}
          </span>
          <span class="wl-trailing">${trailingParts.join("")}</span>
        </button>
        ${renderDetailsSlot()}
      </div>`;
  }

  // Tool call row
  const iconCls = isError
    ? "wl-icon err"
    : entry.exitCode === 0 || entry.verb === "Edited" || entry.verb === "Wrote"
      ? "wl-icon ok"
      : "wl-icon";
  const iconHtml = `<span class="${isRunning ? "wl-icon" : iconCls}">${toolIconSvg(entry)}</span>`;

  const verbHtml = isRunning
    ? `<span class="wl-verb shimmer-text">${esc(entry.verb || "Running")}</span>`
    : `<span class="wl-verb">${esc(entry.verb || "Called")}</span>`;

  const trailingParts = [];
  if (entry.diffStats) trailingParts.push(renderDiffStatHtml(entry.diffStats));
  if (entry.exitCode !== null && entry.exitCode !== undefined) {
    trailingParts.push(`<span class="tag ${entry.exitCode === 0 ? "tag-green" : "tag-red"}">exit ${entry.exitCode}</span>`);
  }
  if (entry.durationMs > 0) trailingParts.push(`<span>${fmtDuration(entry.durationMs)}</span>`);
  if (hasDetails) trailingParts.push(SVG.chevronRight);

  const rowOpenPath =
    entry.rawPath ||
    (["Read", "Edited", "Wrote"].includes(entry.verb) && entry.target && !/\s/.test(entry.target) ? entry.target : "");

  return `
    <div class="wl-row ${isOpen && hasDetails ? "open" : ""}" data-wl-row="${esc(rowKey)}">
      <button type="button" class="wl-line ${hasDetails ? "" : "static"}" ${hasDetails ? `data-toggle-workrow="${esc(rowKey)}"` : ""}>
        ${iconHtml}
        <span class="wl-label">
          ${verbHtml}
          <span class="wl-target ${rowOpenPath ? "wb-chat-link" : ""}" ${rowOpenPath ? `data-wb-open-file="${esc(rowOpenPath)}" title="在右侧工作台打开：${esc(rowOpenPath)}"` : `title="${esc(entry.target || "")}"`}>${esc(entry.target || "")}</span>
        </span>
        <span class="wl-trailing">${trailingParts.join("")}</span>
      </button>
      ${renderDetailsSlot()}
    </div>`;
}

function stripWorkLogStepCount(text) {
  return String(text || "")
    .replace(/[（(]\s*(?:共\s*)?\d+\s*步\s*[）)]/g, "")
    .replace(/共\s*\d+\s*步/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function compactWorkLogPath(raw) {
  let s = String(raw || "")
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s*\(L\d+(?:-\d*)?\)\s*$/i, "")
    .replace(/:\d+(?:-\d*)?\s*$/, "")
    .replace(/\\/g, "/")
    .trim();
  if (!s) return "";
  if (/\s/.test(s)) return s.replace(/\s+/g, " ").slice(0, 56);
  const parts = s.split("/").filter(Boolean);
  if (parts.length <= 2) return s;
  if (parts.length === 3 && s.length <= 42) return parts.join("/");
  const tail3 = parts.slice(-3).join("/");
  if (tail3.length <= 36) return tail3;
  return parts.slice(-2).join("/");
}

function compactWorkLogCommand(raw) {
  let s = String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
  if (!s) return "";
  const cdPrefix = s.match(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*(.+)$/);
  if (cdPrefix && cdPrefix[1]) s = cdPrefix[1].trim();
  return s.length > 64 ? `${s.slice(0, 64)}…` : s;
}

function cleanThinkingSnippet(raw) {
  const s = String(raw || "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) =>
      line
        .replace(/^\s*(?:#{1,6}\s+|>\s+|[-*+]\s+|\d+\.\s+)/, "")
        .replace(/[*_`~]/g, "")
        .trim(),
    )
    .find(Boolean);
  if (!s) return "";
  const normalized = stripWorkLogStepCount(s);
  return normalized.length > 60 ? `${normalized.slice(0, 60)}…` : normalized;
}

function extractWorkLogParamsHint(entry) {
  const hint = { path: "", query: "", command: "", url: "", toolSummary: "" };
  const raw = String(entry?.paramsPreview || "").trim();
  if (!raw) return hint;
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === "object") {
      if (typeof obj.toolSummary === "string") hint.toolSummary = obj.toolSummary.trim();
      const p =
        obj.Path ||
        obj.AbsolutePath ||
        obj.TargetFile ||
        obj.DirectoryPath ||
        obj.path ||
        (Array.isArray(obj.paths) ? obj.paths[0] : "") ||
        (Array.isArray(obj.lineRanges) ? String(obj.lineRanges[0] || "").split(":")[0] : "");
      if (typeof p === "string" && p.trim()) hint.path = p.trim();
      const firstQ = Array.isArray(obj.queries) && obj.queries[0] ? obj.queries[0] : null;
      const firstQVal = firstQ
        ? firstQ.pattern && firstQ.pattern !== "*"
          ? firstQ.pattern
          : firstQ.path || firstQ.pattern
        : "";
      const q = obj.Query || obj.Pattern || obj.query || obj.pattern || firstQVal;
      if (typeof q === "string" && q.trim()) hint.query = q.trim();
      const cmd = obj.CommandLine || obj.command || obj.cmd || "";
      if (typeof cmd === "string" && cmd.trim()) hint.command = cmd.trim();
      const u = obj.Url || obj.URL || obj.url || "";
      if (typeof u === "string" && u.trim()) hint.url = u.trim();
      return hint;
    }
  } catch {
    // paramsPreview may be truncated JSON; fall back to lightweight key extraction
  }
  const pickRegex = (re) => {
    const m = raw.match(re);
    return m && m[1] ? m[1].replace(/\\"/g, '"').trim() : "";
  };
  hint.toolSummary = pickRegex(/"toolSummary"\s*:\s*"([^"]{1,120})"/);
  hint.path = pickRegex(/"(?:Path|AbsolutePath|TargetFile|DirectoryPath|path)"\s*:\s*"([^"]{1,160})"/);
  if (!hint.path) {
    hint.path = pickRegex(/"paths"\s*:\s*\[\s*"([^"]{1,160})"/);
  }
  hint.query = pickRegex(/"(?:Query|Pattern|query|pattern)"\s*:\s*"([^"]{1,120})"/);
  hint.command = pickRegex(/"(?:CommandLine|command|cmd)"\s*:\s*"([^"]{1,160})"/);
  hint.url = pickRegex(/"(?:Url|URL|url)"\s*:\s*"([^"]{1,160})"/);
  return hint;
}

function cleanMcpOrToolLabel(rawName) {
  let s = String(rawName || "").trim();
  if (!s) return "";
  s = s
    .replace(/^default_api:/i, "")
    .replace(/^functions\./i, "")
    .replace(/^mcp_/i, "");
  if (s.includes("/")) {
    const segs = s.split("/").filter(Boolean);
    s = segs[segs.length - 1] || s;
  }
  s = s
    .replace(/^agy-fast_fast_/i, "")
    .replace(/^fast_fast_/i, "")
    .replace(/[_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > 40 ? `${s.slice(0, 40)}…` : s;
}

function formatSearchTarget(rawTarget) {
  const s = String(rawTarget || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  const inMatch = s.match(/^(.+?)\s+in\s+(.+)$/i);
  if (inMatch) {
    const kw = inMatch[1].trim();
    const dir = compactWorkLogPath(inMatch[2].trim());
    return dir ? `${kw}（${dir}）` : kw;
  }
  if (/^[/~.]|\/[^/\s]+\//.test(s) && !/\s/.test(s)) {
    return compactWorkLogPath(s);
  }
  return s.length > 56 ? `${s.slice(0, 56)}…` : s;
}

function formatWebTarget(rawTarget) {
  const s = String(rawTarget || "").replace(/\s+/g, " ").trim();
  if (!s) return "";
  const cleaned = s.replace(/^https?:\/\//i, "").replace(/\/+$/, "");
  return cleaned.length > 52 ? `${cleaned.slice(0, 52)}…` : cleaned;
}

function buildLiveActionPhrase(stateMode, { running, done, error, target = "", colon = false, emptyNoun = "" }) {
  const cleanTarget = stripWorkLogStepCount(target);
  if (stateMode === "running") {
    if (cleanTarget) return colon ? `${running}：${cleanTarget}` : `${running} ${cleanTarget}`;
    return `${running}${emptyNoun}…`;
  }
  if (stateMode === "error") {
    if (cleanTarget) return colon ? `${error}：${cleanTarget}，正在处理中` : `${error} ${cleanTarget}，正在处理中`;
    return `${error}${emptyNoun}，正在处理中`;
  }
  if (cleanTarget) return colon ? `${done}：${cleanTarget}，继续处理中` : `${done} ${cleanTarget}，继续处理中`;
  return `${done}${emptyNoun}，继续处理中`;
}

function formatWorkLogEntryLiveSummary(entry) {
  if (!entry || typeof entry !== "object") return "";
  const stateMode = entry.state === "running" ? "running" : entry.state === "error" ? "error" : "done";

  if (entry.kind === "thinking") {
    const snippet = cleanThinkingSnippet(entry.text);
    if (stateMode === "running") {
      return snippet ? `正在思考：${snippet}` : "正在思考中…";
    }
    if (stateMode === "error") {
      return "思考中断，正在继续处理…";
    }
    return snippet ? `已完成思考：${snippet}，继续处理中` : "已完成思考，正在继续处理…";
  }

  const rawTool = String(entry.toolName || "").trim();
  const rawVerb = String(entry.verb || "").trim();
  const rawTarget = String(entry.target || "").trim();
  const lowerVerb = rawVerb.toLowerCase();
  const paramsHint = extractWorkLogParamsHint(entry);

  // Resolve effective tool token (also unwrap call_mcp_tool target like "server/tool_name")
  let toolToken = rawTool.toLowerCase().replace(/^default_api:/, "").replace(/^functions\./, "");
  let mcpInnerTool = "";
  if ((toolToken === "call_mcp_tool" || lowerVerb === "mcp") && rawTarget.includes("/")) {
    const parts = rawTarget.split("/").filter(Boolean);
    mcpInnerTool = String(parts[parts.length - 1] || "").toLowerCase();
  }
  const matchToken = (mcpInnerTool || toolToken).replace(/^mcp_/, "").replace(/^agy-fast_fast_/, "");
  const targetIsToolName =
    !rawTarget ||
    rawTarget.toLowerCase() === rawTool.toLowerCase() ||
    (toolToken === "call_mcp_tool" && rawTarget.includes("/"));
  const effectiveTarget = targetIsToolName ? "" : rawTarget;

  // 1. Web search / browser / fetch
  if (/(?:^|_)(?:search_web|web_search|google_search)$/.test(matchToken)) {
    const q = formatSearchTarget(effectiveTarget || paramsHint.query);
    return buildLiveActionPhrase(stateMode, {
      running: "正在检索网页",
      done: "已完成网页检索",
      error: "网页检索失败",
      target: q,
      colon: true,
    });
  }
  if (
    /(?:read_url|web_fetch|fetch_url|open_browser|browser_|navigate|http_request|curl_url)/.test(matchToken) ||
    matchToken === "fetch" ||
    matchToken === "web" ||
    lowerVerb === "web"
  ) {
    const webTarget = formatWebTarget(paramsHint.url || effectiveTarget);
    return buildLiveActionPhrase(stateMode, {
      running: "正在访问网页",
      done: "已访问网页",
      error: "访问网页失败",
      target: webTarget,
      colon: true,
    });
  }

  // 2. Code outline / slices / code graph
  if (
    /(?:quick_outline|read_slices|view_file_outline|view_code_item|codegraph_)/.test(matchToken) ||
    matchToken === "outline" ||
    lowerVerb === "outline"
  ) {
    const file = compactWorkLogPath(entry.rawPath || effectiveTarget || paramsHint.path);
    return buildLiveActionPhrase(stateMode, {
      running: "正在查看代码结构",
      done: "已查看代码结构",
      error: "查看代码结构失败",
      target: file,
    });
  }

  // 3. Read file
  if (
    /(?:^|_)(?:read_file|view_file|read_resource|get_file|cat)$/.test(matchToken) ||
    lowerVerb === "read"
  ) {
    const file = compactWorkLogPath(entry.rawPath || effectiveTarget || paramsHint.path);
    return buildLiveActionPhrase(stateMode, {
      running: "正在读取",
      done: "已读取",
      error: "读取失败",
      target: file,
      emptyNoun: "文件",
    });
  }

  // 4. Edit file
  if (
    /(?:^|_)(?:edit_file|apply_edits|replace_file_content|multi_replace_file_content|patch_file|str_replace)$/.test(matchToken) ||
    lowerVerb === "edited" ||
    lowerVerb === "edit"
  ) {
    const file = compactWorkLogPath(entry.rawPath || effectiveTarget || paramsHint.path);
    return buildLiveActionPhrase(stateMode, {
      running: "正在编辑",
      done: "已编辑",
      error: "编辑失败",
      target: file,
      emptyNoun: "文件",
    });
  }

  // 5. Write file
  if (
    /(?:^|_)(?:write_file|write_to_file|create_file|save_file)$/.test(matchToken) ||
    lowerVerb === "wrote" ||
    lowerVerb === "write"
  ) {
    const file = compactWorkLogPath(entry.rawPath || effectiveTarget || paramsHint.path);
    return buildLiveActionPhrase(stateMode, {
      running: "正在写入",
      done: "已写入",
      error: "写入失败",
      target: file,
      emptyNoun: "文件",
    });
  }

  // 6. List directory / resources
  if (
    /(?:^|_)(?:list_dir|list_directory|list_resources)$/.test(matchToken) ||
    lowerVerb === "listed"
  ) {
    const dir = compactWorkLogPath(entry.rawPath || effectiveTarget || paramsHint.path);
    return buildLiveActionPhrase(stateMode, {
      running: "正在查看目录",
      done: "已查看目录",
      error: "查看目录失败",
      target: dir,
    });
  }

  // 7. Search / grep / glob / find
  if (
    /(?:batch_search|grep_search|find_by_name|codebase_search|ripgrep)/.test(matchToken) ||
    /^(?:search|grep|glob|find)$/.test(matchToken) ||
    lowerVerb === "search" ||
    lowerVerb === "searched"
  ) {
    const q = formatSearchTarget(effectiveTarget || paramsHint.query || paramsHint.path || paramsHint.toolSummary);
    return buildLiveActionPhrase(stateMode, {
      running: "正在搜索",
      done: "已搜索",
      error: "搜索失败",
      target: q,
      emptyNoun: "代码",
    });
  }

  // 8. Run command / shell / bash
  if (
    /(?:^|_)(?:run_command|run_checks|command_status|send_command_input|bash|shell|exec|terminal)$/.test(matchToken) ||
    lowerVerb === "ran" ||
    lowerVerb === "running"
  ) {
    const cmd = compactWorkLogCommand(entry.rawCommand || effectiveTarget || paramsHint.command || paramsHint.toolSummary);
    return buildLiveActionPhrase(stateMode, {
      running: "正在执行命令",
      done: "已执行命令",
      error: "执行命令失败",
      target: cmd,
      colon: true,
    });
  }

  // 9. Plan / steps update
  if (
    /(?:^|_)(?:update_steps|todo_write|todowrite|update_plan|updateplan)$/.test(matchToken) ||
    lowerVerb === "plan"
  ) {
    const planTarget = String(effectiveTarget || "")
      .replace(/[（(]\s*\d+\s*\/\s*\d+\s*[）)]/g, "")
      .replace(/\s+/g, " ")
      .trim();
    return buildLiveActionPhrase(stateMode, {
      running: "正在更新进度",
      done: "已更新进度",
      error: "更新进度失败",
      target: planTarget && planTarget !== "步骤清单" ? planTarget : "",
      colon: true,
    });
  }

  // 10. Subagent / workflow collaboration
  if (/(?:invoke_subagent|define_subagent|manage_subagents|send_message|run_workflow|swarm)/.test(matchToken)) {
    return buildLiveActionPhrase(stateMode, {
      running: "正在协同处理子任务",
      done: "已完成子任务协同",
      error: "子任务协同异常",
    });
  }

  // 11. Other MCP / generic tools
  const friendlyDesc =
    (paramsHint.toolSummary && /[\u4e00-\u9fa5]/.test(paramsHint.toolSummary) ? paramsHint.toolSummary : "") ||
    cleanMcpOrToolLabel(effectiveTarget || rawTarget || rawTool);
  return buildLiveActionPhrase(stateMode, {
    running: "正在调用",
    done: "已调用",
    error: "调用失败",
    target: friendlyDesc,
    emptyNoun: "工具",
  });
}

function normalizeLiveActivityText(rawText) {
  const cleaned = stripWorkLogStepCount(rawText);
  if (!cleaned) return "";

  // Match backend formatStepUpdateSummary output: "执行 read_file: src/ui/app.js" / "完成 edit_file: ..."
  const stepSummaryMatch = cleaned.match(/^(执行|完成)\s+([a-zA-Z0-9_.:/-]+)(?:\s*[:：]\s*(.+))?$/);
  if (stepSummaryMatch) {
    return formatWorkLogEntryLiveSummary({
      kind: "tool",
      state: stepSummaryMatch[1] === "完成" ? "done" : "running",
      toolName: stepSummaryMatch[2],
      target: (stepSummaryMatch[3] || "").trim(),
    });
  }

  // Match raw English verb prefixes: "Read src/ui/app.js", "Running npm test", "Edited foo.js"
  const englishVerbMatch = cleaned.match(
    /^(Read|Edited|Edit|Wrote|Write|Search|Searched|Ran|Running|Outline|Listed|Called|MCP)\b(?:\s*[:：]?\s*(.*))?$/i,
  );
  if (englishVerbMatch) {
    const verb = englishVerbMatch[1];
    const isDoneVerb = /^(Edited|Wrote|Searched|Ran|Listed|Called)$/i.test(verb);
    return formatWorkLogEntryLiveSummary({
      kind: "tool",
      state: isDoneVerb ? "done" : "running",
      verb,
      toolName: "",
      target: (englishVerbMatch[2] || "").trim(),
    });
  }

  return cleaned;
}

function formatLiveWorkLogSummary(
  workLog,
  { fallbackActivity = "", defaultText = "正在思考与执行..." } = {},
) {
  const entries = Array.isArray(workLog) ? workLog.filter(Boolean) : [];
  let activeEntry = null;
  for (let i = entries.length - 1; i >= 0; i--) {
    if (entries[i].state === "running") {
      activeEntry = entries[i];
      break;
    }
  }
  if (!activeEntry && entries.length > 0) {
    activeEntry = entries[entries.length - 1];
  }
  if (activeEntry) {
    const summary = formatWorkLogEntryLiveSummary(activeEntry);
    if (summary) return summary;
  }
  const normalizedFallback = normalizeLiveActivityText(fallbackActivity);
  if (normalizedFallback) return normalizedFallback;
  return stripWorkLogStepCount(defaultText) || "正在思考与执行...";
}

function computeLiveWorkLogSig(workLog, fallbackActivity = "") {
  const entries = Array.isArray(workLog) ? workLog.filter(Boolean) : [];
  const summary = formatLiveWorkLogSummary(entries, { fallbackActivity });
  const entriesSig = entries
    .map((e) => {
      const d = e.diffStats ? `${e.diffStats.added || 0}/${e.diffStats.removed || 0}` : "";
      const textLen = e.kind === "thinking" ? String(e.text || "").length : 0;
      const outLen = e.outputPreview ? String(e.outputPreview).length : 0;
      const paramsLen = e.paramsPreview ? String(e.paramsPreview).length : 0;
      return `${e.id || ""}:${e.kind || ""}:${e.state || ""}:${e.verb || ""}:${e.target || ""}:${textLen}:${outLen}:${paramsLen}:${e.exitCode ?? ""}:${d}:${e.durationMs || 0}`;
    })
    .join(";");
  return `${entries.length}|${summary}|${entriesSig}`;
}

function renderWorkLogRowsHtml(entries, groupId, { lazyDetails = true } = {}) {
  // Smart default expansion per row so both short live turns & 30-step MR histories look sharp
  let autoOpenedThink = 0;
  let autoOpenedTool = 0;
  const isLong = entries.length > 8;

  return entries
    .map((entry, idx) => {
      const rowKey = `${groupId}:${entry.id || idx}`;
      let isOpen;
      if (state.workRowState.has(rowKey)) {
        isOpen = state.workRowState.get(rowKey);
      } else if (entry.state === "running") {
        isOpen = true;
      } else if (state.forceExpandAllRows) {
        isOpen = hasWorkRowDetails(entry);
      } else if (!state.expandTraces) {
        isOpen = false;
      } else if (entry.kind === "thinking") {
        if (!isLong || autoOpenedThink < 2) {
          isOpen = true;
          autoOpenedThink++;
        } else {
          isOpen = false;
        }
      } else {
        const hasDiff = Array.isArray(entry.diffLines) && entry.diffLines.length > 0;
        const isLast = idx === entries.length - 1;
        if (entry.state === "error" || hasDiff) {
          isOpen = true;
        } else if (!isLong && entry.toolName === "run_command" && entry.outputPreview && autoOpenedTool < 2) {
          isOpen = true;
          autoOpenedTool++;
        } else if (isLong && isLast && entry.outputPreview && autoOpenedTool < 1) {
          isOpen = true;
          autoOpenedTool++;
        } else {
          isOpen = false;
        }
      }
      return renderWorkLogRow(entry, rowKey, isOpen, { lazyDetails });
    })
    .join("");
}

function renderWorkLogGroup(
  workLog,
  {
    groupId = "wl",
    isLive = false,
    titlePrefix = "",
    diffStats = null,
    totalDurationMs = 0,
    hideDuration = false,
    compactDefault = isLive,
    fallbackActivity = "",
    flat = false,
  } = {},
) {
  const entries = Array.isArray(workLog) ? workLog.filter(Boolean) : [];
  if (!entries.length) return "";

  let thinkCount = 0;
  let toolCount = 0;
  let added = 0;
  let removed = 0;
  let sumMs = totalDurationMs;
  const needAggDiff = !diffStats;
  const needSumMs = !sumMs;
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (e.kind === "thinking") thinkCount++;
    else if (e.kind === "tool") toolCount++;
    if (needAggDiff && e.diffStats) {
      added += Number(e.diffStats.added || 0);
      removed += Number(e.diffStats.removed || 0);
    }
    if (needSumMs) sumMs += Number(e.durationMs || 0);
  }
  const aggDiff = diffStats || (added > 0 || removed > 0 ? { added, removed } : null);

  const groupOpen = state.workGroupState.has(groupId)
    ? state.workGroupState.get(groupId)
    : !compactDefault;

  let entriesSlotHtml = "";
  if (!groupOpen && _wlGroupLazyStore) {
    _wlStoreSet(_wlGroupLazyStore, groupId, { entries, isLive }, _WL_GROUP_LAZY_MAX);
    entriesSlotHtml = `<div class="worklog-entries" data-wl-group-lazy="${esc(groupId)}"></div>`;
  } else {
    const rowsHtml = renderWorkLogRowsHtml(entries, groupId, { lazyDetails: !isLive });
    entriesSlotHtml = `<div class="worklog-entries">${rowsHtml}</div>`;
  }

  let summaryText = "";
  let summaryPlain = "";
  if (isLive) {
    summaryPlain = formatLiveWorkLogSummary(entries, {
      fallbackActivity,
      defaultText: titlePrefix || "正在思考与执行...",
    });
    summaryText = `<span class="worklog-summary-text shimmer-text">${esc(summaryPlain)}</span>`;
  } else {
    const parts = [];
    if (titlePrefix) parts.push(titlePrefix);
    if (thinkCount > 0 && toolCount > 0) parts.push(`思考 ${thinkCount} 次 · 工具 ${toolCount} 次`);
    else if (thinkCount > 0) parts.push(`思考 ${thinkCount} 次`);
    else parts.push(`调用工具 ${toolCount} 次`);
    if (!hideDuration && sumMs > 0) parts.push(fmtDuration(sumMs));
    summaryPlain = parts.join(" · ");
    summaryText = `<span class="worklog-summary-text">${esc(summaryPlain)}</span>`;
  }

  const flatLeadIcon = flat
    ? isLive
      ? `<span class="wl-flat-lead-icon" aria-hidden="true">${SVG.terminal}</span>`
      : thinkCount > 0 && toolCount === 0
        ? `<span class="wl-flat-lead-icon" aria-hidden="true">${SVG.brain}</span>`
        : `<span class="wl-flat-lead-icon" aria-hidden="true">${SVG.fileText}</span>`
    : "";

  return `
    <div class="worklog-group ${isLive ? "is-live " : ""}${groupOpen ? "" : "collapsed"}" data-wl-group="${esc(groupId)}"${flat ? ' data-wl-flat="1"' : ""}>
      <button type="button" class="worklog-summary-btn${isLive ? " is-live" : ""}${flat ? " is-flat" : ""}" data-toggle-workgroup="${esc(groupId)}" aria-expanded="${groupOpen ? "true" : "false"}" title="${esc(summaryPlain)}">
        ${flat ? flatLeadIcon : SVG.chevronDown}
        ${summaryText}
        ${renderDiffStatHtml(aggDiff)}
        ${flat ? SVG.chevronRight : ""}
      </button>
      ${entriesSlotHtml}
    </div>`;
}

function resolveWorkLogEntriesFallback(gid) {
  if (!gid || typeof state === "undefined") return null;
  if (gid.startsWith("chat:")) {
    const rest = gid.slice(5);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      const cid = rest.slice(0, sep);
      const msgId = rest.slice(sep + 1);
      const chat = (state.chats || []).find((c) => c.id === cid);
      const item = (chat?.timeline || []).find((ev) => ev.id === msgId);
      if (Array.isArray(item?.workLog)) return { entries: item.workLog, isLive: false };
    }
  } else if (gid.startsWith("live:chat:")) {
    const rest = gid.slice(10);
    const sep = rest.indexOf(":");
    if (sep > 0) {
      const cid = rest.slice(0, sep);
      const mid = rest.slice(sep + 1);
      const chat = (state.chats || []).find((c) => c.id === cid);
      const member = (chat?.members || []).find((m) => m.id === mid);
      if (Array.isArray(member?.runtime?.liveWorkLog)) return { entries: member.runtime.liveWorkLog, isLive: true };
    }
  } else if (gid.startsWith("live:ar:") || gid.startsWith("ar:") || gid.startsWith("ar-err:") || gid.startsWith("audit:") || gid.startsWith("ar-hist:")) {
    const isLive = gid.startsWith("live:ar:");
    const isHist = gid.startsWith("ar-hist:");
    const eid = isLive
      ? gid.slice(8)
      : gid.startsWith("ar-err:")
        ? gid.slice(7)
        : isHist
          ? gid.slice(8)
          : gid.startsWith("audit:")
            ? gid.slice(6)
            : gid.slice(3);
    let found = (state.audit || []).find((e) => e && e.id === eid) || null;
    if (!found && typeof getMergedAutoReplyChats === "function") {
      for (const c of getMergedAutoReplyChats()) {
        const hit = (c.entries || []).find((e) => e && e.id === eid);
        if (hit) {
          found = hit;
          break;
        }
      }
    }
    if (found) {
      if (isHist) {
        const convId = found.routing?.conversationId;
        const tr = convId ? state.conversationTraces?.get?.(convId) : null;
        const lastTurn = tr?.turns?.[tr.turns.length - 1];
        if (Array.isArray(lastTurn?.workLog)) return { entries: lastTurn.workLog, isLive: false };
      }
      const wl = isLive ? found.liveWorkLog : found.workLog;
      if (Array.isArray(wl)) return { entries: wl, isLive };
    }
  }
  return null;
}

function hydrateWorkLogGroupElement(groupEl, gid) {
  if (!groupEl || typeof groupEl.querySelector !== "function") return;
  const entriesEl = groupEl.querySelector(".worklog-entries[data-wl-group-lazy]");
  if (!entriesEl) return;
  const payload = _wlGroupLazyStore?.get(gid) || resolveWorkLogEntriesFallback(gid);
  entriesEl.removeAttribute("data-wl-group-lazy");
  if (!payload || !Array.isArray(payload.entries)) return;
  entriesEl.innerHTML = renderWorkLogRowsHtml(payload.entries, gid, { lazyDetails: !payload.isLive });
  bindWorkLogInteractions(entriesEl);
  if (typeof bindWorkbenchChatLinks === "function") {
    const paneChatId =
      groupEl.closest?.("[data-chat-pane-id]")?.getAttribute?.("data-chat-pane-id") ||
      (state.activeView?.kind === "chat" ? state.activeView.id : "");
    if (paneChatId) bindWorkbenchChatLinks(entriesEl, paneChatId);
  }
}

function hydrateWorkLogRowElement(rowEl, rkey) {
  if (!rowEl || typeof rowEl.querySelector !== "function") return;
  const detailsEl = rowEl.querySelector(".wl-details[data-wl-lazy]");
  if (!detailsEl) return;
  let entry = _wlRowLazyStore?.get(rkey) || null;
  if (!entry) {
    const gid = rowEl.closest?.(".worklog-group")?.getAttribute?.("data-wl-group") || "";
    const fallback = gid ? _wlGroupLazyStore?.get(gid) || resolveWorkLogEntriesFallback(gid) : null;
    if (fallback && Array.isArray(fallback.entries)) {
      const suffix = gid && rkey.startsWith(`${gid}:`) ? rkey.slice(gid.length + 1) : "";
      entry = fallback.entries.find((e, idx) => e && String(e.id || idx) === suffix) || null;
    }
  }
  detailsEl.removeAttribute("data-wl-lazy");
  if (!entry) return;
  detailsEl.innerHTML = renderWorkRowDetails(entry);
  if (typeof bindWorkbenchChatLinks === "function") {
    const paneChatId =
      rowEl.closest?.("[data-chat-pane-id]")?.getAttribute?.("data-chat-pane-id") ||
      (state.activeView?.kind === "chat" ? state.activeView.id : "");
    if (paneChatId) bindWorkbenchChatLinks(detailsEl, paneChatId);
  }
}

function bindWorkLogInteractions(root) {
  if (!root) return;
  root.querySelectorAll("[data-toggle-workgroup]").forEach((btn) => {
    if (btn.dataset.boundWl) return;
    btn.dataset.boundWl = "1";
    btn.addEventListener("click", () => {
      const gid = btn.getAttribute("data-toggle-workgroup");
      const groupEl = btn.closest(".worklog-group");
      if (!groupEl || !gid) return;
      const collapsed = groupEl.classList.toggle("collapsed");
      btn.setAttribute("aria-expanded", collapsed ? "false" : "true");
      state.workGroupState.set(gid, !collapsed);
      if (!collapsed) {
        hydrateWorkLogGroupElement(groupEl, gid);
      }
    });
  });

  root.querySelectorAll("[data-toggle-workrow]").forEach((btn) => {
    if (btn.dataset.boundWl) return;
    btn.dataset.boundWl = "1";
    btn.addEventListener("click", () => {
      const rkey = btn.getAttribute("data-toggle-workrow");
      const rowEl = btn.closest(".wl-row");
      if (!rowEl || !rkey) return;
      const opened = rowEl.classList.toggle("open");
      state.workRowState.set(rkey, opened);
      if (opened) {
        hydrateWorkLogRowElement(rowEl, rkey);
      }
    });
  });
}

// ==================== Retroactive Conversation Trace Loader ====================

const _TRACE_CACHE_MAX = 30;
const _AR_HISTORY_CACHE_MAX = 15;

function _setBoundedMapEntry(map, key, val, maxSize) {
  if (!map) return;
  if (map.has(key)) map.delete(key);
  map.set(key, val);
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

async function ensureConversationTrace(conversationId, { force = false } = {}) {
  const cid = String(conversationId || "").trim();
  if (!cid) return null;
  const existing = state.conversationTraces.get(cid);
  if (existing && (existing.loading || existing.refreshing)) return existing;
  if (existing && existing.loaded && !force) {
    _setBoundedMapEntry(state.conversationTraces, cid, existing, _TRACE_CACHE_MAX);
    return existing;
  }

  const isRefresh = Boolean(existing && existing.loaded);
  const prevShowAll = Boolean(existing?.showAllTurns);
  const entry = isRefresh
    ? { ...existing, refreshing: true }
    : { loading: true, refreshing: false, loaded: false, found: false, turns: [], error: "", showAllTurns: prevShowAll, fetchedAt: 0 };
  _setBoundedMapEntry(state.conversationTraces, cid, entry, _TRACE_CACHE_MAX);

  try {
    const res = await api(`/api/conversations/${encodeURIComponent(cid)}/trace`);
    const trace = res.trace || { found: false, turns: [] };
    _setBoundedMapEntry(
      state.conversationTraces,
      cid,
      {
        loading: false,
        refreshing: false,
        loaded: true,
        found: Boolean(trace.found),
        turns: Array.isArray(trace.turns) ? trace.turns : [],
        error: trace.error || "",
        showAllTurns: prevShowAll,
        fetchedAt: Date.now(),
      },
      _TRACE_CACHE_MAX,
    );
  } catch (err) {
    _setBoundedMapEntry(
      state.conversationTraces,
      cid,
      {
        loading: false,
        refreshing: false,
        loaded: true,
        found: isRefresh ? Boolean(existing.found) : false,
        turns: isRefresh && Array.isArray(existing.turns) ? existing.turns : [],
        error: err.message,
        showAllTurns: prevShowAll,
        fetchedAt: Date.now(),
      },
      _TRACE_CACHE_MAX,
    );
  }
  renderSidebar();
  renderWorkspace();
  return state.conversationTraces.get(cid);
}

function maybeRefreshConversationTrace(conversationId, updatedAt = 0) {
  const cid = String(conversationId || "").trim();
  if (!cid) return;
  const existing = state.conversationTraces.get(cid);
  if (!existing) {
    void ensureConversationTrace(cid);
    return;
  }
  if (!existing.loading && !existing.refreshing && updatedAt > (existing.fetchedAt || 0)) {
    void ensureConversationTrace(cid, { force: true });
  }
}

function renderHistoricalTraceSection(conversationId, labelPrefix = "子 Agent") {
  const cid = String(conversationId || "").trim();
  if (!cid) return "";
  const trace = state.conversationTraces.get(cid);
  if (!trace || trace.loading) {
    return `
      <div class="trace-loader-card">
        <span style="display:inline-flex;align-items:center;gap:8px">
          <span class="shimmer-text">正在加载 ${esc(labelPrefix)} 历史思考与工具调用轨迹 (${esc(cid.slice(0, 8))})...</span>
        </span>
      </div>`;
  }
  if (!trace.found || !trace.turns.length) return "";

  const substantive = trace.turns.filter((t) => (t.workLog || []).length > 0);
  if (!substantive.length) return "";

  let totalThink = 0;
  let totalTool = 0;
  let totalAdded = 0;
  let totalRemoved = 0;
  for (const t of substantive) {
    for (const w of t.workLog || []) {
      if (w.kind === "thinking") totalThink++;
      else totalTool++;
    }
    if (t.diffStats) {
      totalAdded += Number(t.diffStats.added || 0);
      totalRemoved += Number(t.diffStats.removed || 0);
    }
  }
  const aggDiff = totalAdded > 0 || totalRemoved > 0 ? { added: totalAdded, removed: totalRemoved } : null;

  const showAll = Boolean(trace.showAllTurns);
  const visibleTurns = showAll || substantive.length <= 3 ? substantive : substantive.slice(-3);
  const hiddenCount = substantive.length - visibleTurns.length;

  const turnsHtml = visibleTurns
    .map((t, idx) => {
      const isLatest = idx === visibleTurns.length - 1;
      const gid = `hist:${cid}:t${t.turnIndex}`;
      const userHint = t.userPreview
        ? String(t.userPreview).replace(/\s+/g, " ").trim().slice(0, 68)
        : "";
      const titlePrefix = `第 ${t.turnIndex} 轮${userHint ? ` · ${userHint}` : ""}`;
      return `
        <article class="turn-assistant">
          ${renderWorkLogGroup(t.workLog, {
            groupId: gid,
            titlePrefix,
            diffStats: t.diffStats,
            compactDefault: !isLatest && visibleTurns.length > 2,
          })}
        </article>`;
    })
    .join("");

  return `
    <div class="trace-loader-card">
      <div style="display:flex;align-items:center;gap:8px;min-width:0;flex-wrap:wrap">
        <span class="tag tag-blue">agy 轨迹</span>
        <span style="color:var(--text-secondary);font-weight:520">${esc(labelPrefix)} 完整思考与工具调用</span>
        <span class="muted">共 ${substantive.length} 轮 · 思考 ${totalThink} 次 · 工具 ${totalTool} 次</span>
        ${renderDiffStatHtml(aggDiff)}
      </div>
      <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
        <button type="button" class="btn btn-ghost btn-xs" data-refresh-trace="${esc(cid)}" ${trace.refreshing ? "disabled" : ""}>${
          trace.refreshing ? "刷新中..." : "刷新轨迹"
        }</button>
        ${
          hiddenCount > 0 || showAll
            ? `<button type="button" class="btn btn-ghost btn-xs" data-toggle-all-turns="${esc(cid)}">${
                showAll ? "仅看最近 3 轮" : `展开较早 ${hiddenCount} 轮`
              }</button>`
            : ""
        }
      </div>
    </div>
    ${turnsHtml}`;
}

// ==================== Navigation & Merged Data Helpers ====================

const AUTO_REPLY_NOISE_REASONS = new Set([
  "group_not_mentioned",
  "bot_sender",
  "bot_llm_reject",
  "not_in_whitelist",
  "stale_history",
]);

function mergeAutoReplyChatWithHistory(baseChat, sessionId, extraEntries) {
  const byEntryId = new Map();
  let seq = 0;
  const addEntry = (e) => {
    if (!e) return;
    const key = e.id ? `id:${e.id}` : `idx:${seq++}`;
    const prev = byEntryId.get(key);
    byEntryId.set(key, { entry: e, order: prev ? prev.order : seq++ });
  };
  for (const e of extraEntries || []) addEntry(e);
  for (const e of baseChat?.entries || []) addEntry(e);

  const entries = [...byEntryId.values()]
    .sort((a, b) => {
      const ta = a.entry.receivedAt || a.entry.updatedAt || 0;
      const tb = b.entry.receivedAt || b.entry.updatedAt || 0;
      if (ta !== tb) return ta - tb;
      return a.order - b.order;
    })
    .map((x) => x.entry);
  const noiseFiltered = false;

  const chatType =
    baseChat?.chatType ||
    entries.find((e) => e.chatType)?.chatType ||
    (sessionId.startsWith("4_") || sessionId.startsWith("2_") ? "group" : "dm");

  let sessionTitle = baseChat?.sessionTitle || "";
  if (!sessionTitle) {
    for (const e of entries) {
      if (e.sessionTitle) {
        sessionTitle = e.sessionTitle;
        break;
      }
      if (chatType === "dm" && e.senderName && e.senderType !== "OWNER") {
        sessionTitle = e.senderName;
      }
    }
  }

  let lastActivityAt = noiseFiltered
    ? Math.max(
        baseChat?.threadInfo?.lastAgentReplyAt || 0,
        baseChat?.threadInfo?.lastHumanMessageAt || 0,
        baseChat?.threadInfo?.conversations?.[0]?.lastActiveAt || 0,
      )
    : baseChat?.lastActivityAt || 0;
  let lastSender = noiseFiltered ? "" : baseChat?.lastSender || "";
  let lastPreview = noiseFiltered ? "" : baseChat?.lastPreview || "";
  let repliedCount = 0;
  let skippedCount = 0;
  let pausedCount = 0;
  let errorCount = 0;
  let processingCount = 0;

  for (const entry of entries) {
    const ts = Math.max(entry.updatedAt || 0, entry.receivedAt || 0);
    if (ts >= lastActivityAt) {
      lastActivityAt = ts;
      lastSender = entry.senderName || "";
      lastPreview = entry.replyText
        ? `回复: ${entry.replyText}`
        : entry.cleanText || entry.text || entry.reason || "";
    }
    if (entry.status === "replied" || entry.status === "dry_run" || entry.status === "escalated") repliedCount++;
    else if (entry.status === "paused") pausedCount++;
    else if (entry.status === "error") errorCount++;
    else if (entry.status === "processing") processingCount++;
    else skippedCount++;
  }

  const hasThreads = Boolean(baseChat?.threadInfo?.conversations?.length);
  const humanCooldownActive = Boolean(baseChat?.humanCooldownActive);
  const isNoiseOnly =
    !hasThreads &&
    !humanCooldownActive &&
    repliedCount === 0 &&
    pausedCount === 0 &&
    errorCount === 0 &&
    processingCount === 0 &&
    entries.length > 0 &&
    entries.every((e) => AUTO_REPLY_NOISE_REASONS.has(e.reason));

  let channel = baseChat?.channel || "";
  let bindingId = extractChannelBindingId(baseChat);
  let botName = extractChannelBotName(baseChat);
  if (!channel || !bindingId || !botName) {
    for (let i = entries.length - 1; i >= 0; i--) {
      const ent = entries[i];
      if (!channel && ent?.channel) channel = ent.channel;
      if (!bindingId) bindingId = extractChannelBindingId(ent);
      if (!botName) botName = extractChannelBotName(ent);
      if (channel && bindingId && botName) break;
    }
  }

  return {
    ...(baseChat || {}),
    sessionId,
    sessionTitle: sessionTitle || sessionId,
    chatType,
    ...(channel ? { channel } : {}),
    ...(bindingId ? { bindingId } : {}),
    ...(botName ? { botName } : {}),
    lastActivityAt,
    lastPreview,
    lastSender,
    repliedCount,
    skippedCount,
    pausedCount,
    errorCount,
    processingCount,
    humanCooldownActive,
    humanCooldownRemainingMs: baseChat?.humanCooldownRemainingMs || 0,
    threadInfo: baseChat?.threadInfo || null,
    isNoiseOnly,
    entries,
  };
}

let _mergedArCache = { key: "", chatsRef: null, result: null };

function _computeMergedArCacheKey() {
  const chats = state.autoReplyChats || [];
  const hist = state.autoReplyHistoryCache;
  const pinned = state.pinnedAutoReplySessions || [];
  let key = `${chats.length}|${hist ? hist.size : 0}|${pinned.length}`;
  for (let i = 0; i < chats.length; i++) {
    const c = chats[i];
    const ents = c?.entries;
    const len = Array.isArray(ents) ? ents.length : 0;
    const last = len > 0 ? ents[len - 1] : null;
    key += `;${c?.sessionId || ""}:${len}:${c?.lastActivityAt || 0}:${c?.processingCount || 0}:${c?.repliedCount || 0}:${c?.humanCooldownActive ? 1 : 0}:${last?.id || ""}:${last?.status || ""}:${last?.updatedAt || 0}:${last?.liveWorkLog?.length || 0}:${last?.liveActivity || ""}`;
  }
  if (hist && hist.size > 0) {
    for (const [sid, arr] of hist.entries()) {
      const len = Array.isArray(arr) ? arr.length : 0;
      const last = len > 0 ? arr[len - 1] : null;
      key += `#${sid}:${len}:${last?.id || ""}:${last?.status || ""}:${last?.updatedAt || 0}`;
    }
  }
  if (pinned.length > 0) {
    for (let i = 0; i < pinned.length; i++) {
      key += `^${pinned[i]?.sessionId || ""}`;
    }
  }
  return key;
}

function getMergedAutoReplyChats() {
  const cacheKey = _computeMergedArCacheKey();
  if (
    _mergedArCache.result &&
    _mergedArCache.key === cacheKey &&
    _mergedArCache.chatsRef === state.autoReplyChats
  ) {
    return _mergedArCache.result;
  }
  const byId = new Map();
  for (const chat of state.autoReplyChats) {
    byId.set(chat.sessionId, chat);
  }
  for (const [sid, extraEntries] of state.autoReplyHistoryCache.entries()) {
    if (!Array.isArray(extraEntries) || !extraEntries.length) continue;
    byId.set(sid, mergeAutoReplyChatWithHistory(byId.get(sid) || null, sid, extraEntries));
  }
  for (const stub of state.pinnedAutoReplySessions) {
    if (!byId.has(stub.sessionId)) {
      byId.set(stub.sessionId, {
        sessionId: stub.sessionId,
        sessionTitle: stub.sessionTitle || stub.sessionId,
        chatType: stub.chatType || (stub.sessionId.startsWith("4_") || stub.sessionId.startsWith("2_") ? "group" : "dm"),
        lastActivityAt: stub.openedAt || Date.now(),
        lastPreview: "已打开会话",
        lastSender: "",
        repliedCount: 0,
        skippedCount: 0,
        pausedCount: 0,
        errorCount: 0,
        processingCount: 0,
        humanCooldownActive: false,
        humanCooldownRemainingMs: 0,
        threadInfo: null,
        isNoiseOnly: false,
        entries: [],
      });
    }
  }
  const result = [...byId.values()].sort((a, b) => (b.lastActivityAt || 0) - (a.lastActivityAt || 0));
  _mergedArCache = { key: cacheKey, chatsRef: state.autoReplyChats, result };
  return result;
}

function getLinkedSession(chat) {
  if (!chat || typeof chat !== "object") return null;
  if (chat.linkedSession && typeof chat.linkedSession === "object") return chat.linkedSession;
  if (chat.linkedChannel && typeof chat.linkedChannel === "object") return chat.linkedChannel;
  if (chat.linkedExternalSession && typeof chat.linkedExternalSession === "object") return chat.linkedExternalSession;
  for (const [k, v] of Object.entries(chat)) {
    if (/^linked[A-Z]/.test(k) && v && typeof v === "object" && !Array.isArray(v) && v.sessionId) {
      return v;
    }
  }
  return null;
}

function extractChannelBindingId(obj) {
  if (!obj || typeof obj !== "object") return "";
  if (typeof obj.bindingId === "string" && obj.bindingId.trim()) return obj.bindingId.trim();
  for (const [k, v] of Object.entries(obj)) {
    if (/BindingId$/.test(k) && typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function extractChannelBotName(obj) {
  if (!obj || typeof obj !== "object") return "";
  if (typeof obj.botName === "string" && obj.botName.trim()) return obj.botName.trim();
  for (const [k, v] of Object.entries(obj)) {
    if (/BotName$/.test(k) && typeof v === "string" && v.trim()) return v.trim();
  }
  return "";
}

function extractReviewerUserId(reviewer) {
  if (!reviewer || typeof reviewer !== "object") return "";
  const direct = reviewer.userId || reviewer.id || reviewer.accountId || "";
  if (String(direct).trim()) return String(direct).trim();
  for (const [k, v] of Object.entries(reviewer)) {
    if (/userId$/i.test(k) && v !== undefined && v !== null && String(v).trim()) {
      return String(v).trim();
    }
  }
  return "";
}

// ==================== Dynamic Plugin UI Host ====================

function getPluginNavIconSvg(iconName = "") {
  const key = String(iconName || "").trim().toLowerCase();
  if (key === "bot" || key === "robot") {
    return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="12" rx="3"/><path d="M12 2v6"/><circle cx="12" cy="2" r="1"/><circle cx="9" cy="14" r="1.2" fill="currentColor" stroke="none"/><circle cx="15" cy="14" r="1.2" fill="currentColor" stroke="none"/><path d="M9.5 17.5h5"/></svg>';
  }
  if (key === "chat" || key === "message") return SVG.chat;
  if (key === "terminal") return SVG.terminal;
  if (key === "sparkles") return SVG.sparkles;
  if (key === "settings" || key === "gear") return SVG.gearSm;
  if (key === "shield") return SVG.shield;
  if (key === "layers") return SVG.layers;
  return '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/></svg>';
}

function getPluginNavItems() {
  const items = state.pluginUi?.manifest?.navItems;
  return Array.isArray(items) ? items : [];
}

function resolvePluginStatusSlice(fullStatus, navItem) {
  if (!fullStatus || typeof fullStatus !== "object" || !navItem) return null;
  const key = String(navItem.statusKey || "").trim();
  const pid = String(navItem.pluginId || "").trim();
  if (fullStatus.plugins && typeof fullStatus.plugins === "object") {
    if (key && fullStatus.plugins[key] && typeof fullStatus.plugins[key] === "object") return fullStatus.plugins[key];
    if (pid && fullStatus.plugins[pid] && typeof fullStatus.plugins[pid] === "object") return fullStatus.plugins[pid];
  }
  if (key && fullStatus[key] && typeof fullStatus[key] === "object") return fullStatus[key];
  if (pid && fullStatus[pid] && typeof fullStatus[pid] === "object") return fullStatus[pid];
  return null;
}

function applyPluginStatusPatch(statusKey, res) {
  if (!res || typeof res !== "object") return;
  const st = res.status;
  if (!st || typeof st !== "object") return;
  if ("transportMode" in st || "account" in st || "agent" in st || "plugins" in st) {
    state.status = st;
  } else if (statusKey) {
    const prevPlugins = state.status?.plugins && typeof state.status.plugins === "object" ? state.status.plugins : {};
    state.status = {
      ...(state.status || {}),
      [statusKey]: st,
      plugins: { ...prevPlugins, [statusKey]: st },
    };
  }
}

function buildPluginHostDeps(navItem) {
  const statusKey = String(navItem?.statusKey || navItem?.pluginId || "").trim();
  return {
    pluginId: navItem?.pluginId || "",
    navItemId: navItem?.id || "",
    api,
    showToast,
    getConfig: () => state.config || {},
    getStatus: () => state.status || {},
    applyPluginStatusResponse: (res) => {
      applyPluginStatusPatch(statusKey, res);
      renderStatus();
    },
    onConfigSaved: (res) => {
      if (res?.config && typeof res.config === "object") {
        state.config = res.config;
        fillConfigForm(state.config);
        populateReviewerSelect();
      }
      if (res?.status) {
        applyPluginStatusPatch(statusKey, res);
      }
      renderStatus();
      renderSidebar();
    },
    onConfigLocalEnabledSync: (enabled, returnedConfig) => {
      if (returnedConfig && typeof returnedConfig === "object") {
        state.config = returnedConfig;
      } else if (statusKey && state.config && typeof state.config === "object") {
        const prevSlice =
          state.config[statusKey] && typeof state.config[statusKey] === "object" ? state.config[statusKey] : {};
        state.config = {
          ...state.config,
          [statusKey]: { ...prevSlice, enabled: Boolean(enabled) },
        };
      }
      fillConfigForm(state.config);
    },
    hasAutoReplySession: (sessionId) =>
      getMergedAutoReplyChats().some((c) => c.sessionId === sessionId),
    openGroupSession: (sessionId, sessionTitle) => {
      if (!sessionId) return;
      openAutoReplySessionStub(sessionId, sessionTitle || sessionId, "group", { navigate: true });
    },
    renderMobileNavBtnHtml,
    renderSidebarExpandBtnHtml,
    fmtAgo,
  };
}

function getPluginGlobalModule(navItem) {
  const globalName = String(navItem?.globalObject || "").trim();
  if (!globalName || typeof window === "undefined") return null;
  const mod = window[globalName];
  return mod && typeof mod === "object" ? mod : null;
}

function initPluginGlobal(navItem) {
  const globalName = String(navItem?.globalObject || "").trim();
  if (!globalName) return null;
  const mod = getPluginGlobalModule(navItem);
  if (!mod) return null;
  if (!state.pluginUi.initializedGlobals.has(globalName)) {
    state.pluginUi.initializedGlobals.add(globalName);
    if (typeof mod.init === "function") {
      try {
        mod.init(buildPluginHostDeps(navItem));
      } catch (err) {
        console.error(`[plugin-ui] init(${globalName}) failed:`, err);
      }
    }
  }
  return mod;
}

function updateGenericPluginStatusPill(navItem, statusSlice) {
  const pillId = String(navItem?.statusPillId || `pluginStatusPill_${navItem?.id || ""}`).trim();
  const pill = pillId ? document.getElementById(pillId) : null;
  if (!pill) return;
  const running = Boolean(statusSlice?.running);
  const connected = Boolean(statusSlice?.connected);
  const lastError = String(statusSlice?.lastError || "").trim();
  const bindingsCount = Array.isArray(statusSlice?.bindings) ? statusSlice.bindings.length : 0;
  pill.className = "sidebar-plugin-pill";
  if (running) {
    if (lastError && !connected) {
      pill.classList.add("is-error");
      pill.textContent = "异常";
    } else if (lastError) {
      pill.classList.add("is-warn");
      pill.textContent = "告警";
    } else {
      pill.classList.add("is-running");
      pill.textContent = bindingsCount > 0 ? `${bindingsCount} 项` : "运行中";
    }
  } else if (lastError) {
    pill.classList.add("is-error");
    pill.textContent = "异常";
  } else {
    pill.classList.add("is-stopped");
    pill.textContent = "未启动";
  }
}

function renderPluginNavSlot() {
  const slot = document.getElementById("pluginNavSlot");
  if (!slot) return;
  const navItems = getPluginNavItems();
  if (!navItems.length) {
    slot.innerHTML = "";
    slot.classList.add("hidden");
    return;
  }
  slot.classList.remove("hidden");
  slot.innerHTML = navItems
    .map((item) => {
      const id = String(item.id || "").trim();
      const btnId = String(item.buttonId || `btnPluginNav_${id}`).trim();
      const pillId = String(item.statusPillId || (item.statusKey ? `pluginStatusPill_${id}` : "")).trim();
      const isActive = state.activeView?.kind === "plugin" && state.activeView.id === id;
      return `
        <button type="button" class="sidebar-new-chat-btn sidebar-plugin-nav-btn ${isActive ? "active" : ""}" id="${esc(btnId)}" data-plugin-nav-id="${esc(id)}" data-plugin-id="${esc(item.pluginId || "")}" title="${esc(item.title || item.label || id)}">
          <span class="sidebar-new-chat-icon" aria-hidden="true">${getPluginNavIconSvg(item.icon)}</span>
          <span class="sidebar-new-chat-label">${esc(item.label || id)}</span>
          ${pillId ? `<span class="sidebar-plugin-pill is-stopped" id="${esc(pillId)}">未启动</span>` : ""}
        </button>`;
    })
    .join("");
  slot.querySelectorAll("[data-plugin-nav-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const navId = btn.getAttribute("data-plugin-nav-id");
      if (navId) openPluginView(navId);
    });
  });
  syncPluginUiStatus(state.status);
}

function renderPluginSettingsSlot() {
  const slot = document.getElementById("pluginSettingsSlot");
  if (!slot) return;
  const sections = Array.isArray(state.pluginUi?.manifest?.settingsSections)
    ? state.pluginUi.manifest.settingsSections
    : [];
  const navItems = getPluginNavItems();
  if (!sections.length && !navItems.length) {
    slot.innerHTML = "";
    slot.classList.add("hidden");
    return;
  }
  const cards = [];
  if (sections.length) {
    for (const sec of sections) {
      const navTarget = sec.navId || navItems.find((n) => n.pluginId === sec.pluginId)?.id || "";
      cards.push(`
        <div class="section-block" data-plugin-settings-section="${esc(sec.id || sec.pluginId || "")}">
          <div class="section-head">
            <h3>${esc(sec.title || sec.label || sec.pluginId || "插件配置")}</h3>
            ${sec.subtitle ? `<span class="muted" style="font-size:11.5px;">${esc(sec.subtitle)}</span>` : ""}
          </div>
          <div class="plugin-status-card">
            <div class="plugin-status-main">
              <div class="plugin-status-meta">${esc(sec.description || "该插件提供了独立配置与管理页面")}</div>
            </div>
            ${
              navTarget
                ? `<div class="plugin-status-actions">
                     <button type="button" class="btn btn-primary btn-sm" data-open-plugin-nav="${esc(navTarget)}">打开管理页面</button>
                   </div>`
                : ""
            }
          </div>
        </div>`);
    }
  }
  if (!cards.length) {
    slot.innerHTML = "";
    slot.classList.add("hidden");
    return;
  }
  slot.classList.remove("hidden");
  slot.innerHTML = cards.join("");
  slot.querySelectorAll("[data-open-plugin-nav]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const navId = btn.getAttribute("data-open-plugin-nav");
      closeModal("settingsModal");
      if (navId) openPluginView(navId);
    });
  });
}

function renderMonitorPluginCards(fullStatus) {
  const wrap = document.getElementById("monitorPluginCards");
  if (!wrap) return;
  const navItems = getPluginNavItems();
  const cards = [];
  for (const item of navItems) {
    const slice = resolvePluginStatusSlice(fullStatus, item);
    if (!slice) continue;
    const running = Boolean(slice.running);
    const connected = Boolean(slice.connected);
    const enabled = Boolean(slice.enabled);
    const lastError = String(slice.lastError || "").trim();
    const bindings = Array.isArray(slice.bindings) ? slice.bindings : [];
    if (!enabled && !running && !lastError && !bindings.length) continue;
    const pillText = running
      ? lastError && !connected
        ? "连接异常"
        : lastError
          ? "运行中（有报错）"
          : connected
            ? "运行中"
            : "启动中"
      : lastError
        ? "连接异常"
        : "已停止";
    const pillCls = running
      ? lastError && !connected
        ? "tag tag-red"
        : lastError
          ? "tag tag-amber"
          : connected
            ? "tag tag-green"
            : "tag tag-blue"
      : lastError
        ? "tag tag-red"
        : "tag";
    const stats = slice.stats && typeof slice.stats === "object" ? slice.stats : {};
    const statLine = [
      bindings.length ? `绑定 ${bindings.length}` : "",
      stats.received ? `收 ${stats.received}` : "",
      stats.replied ? `回 ${stats.replied}` : "",
      stats.errors ? `错 ${stats.errors}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const metaLine = [
      slice.authUser ? `账号 ${slice.authUser}` : "",
      slice.lastPollAt ? `最近轮询 ${fmtAgo(slice.lastPollAt)}` : "",
      lastError ? `报错: ${lastError}` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    cards.push(`
      <div class="plugin-status-card" data-monitor-plugin="${esc(item.id)}">
        <div class="plugin-status-main">
          <div class="plugin-status-title-row">
            <span class="plugin-status-title">${esc(item.label || item.pluginId || item.id)}</span>
            <span class="${pillCls}">${esc(pillText)}</span>
            ${statLine ? `<span class="muted mono" style="font-size:11.2px;">${esc(statLine)}</span>` : ""}
          </div>
          ${metaLine ? `<div class="plugin-status-meta">${esc(metaLine)}</div>` : ""}
        </div>
        <div class="plugin-status-actions">
          <button type="button" class="btn btn-ghost btn-xs" data-monitor-open-plugin="${esc(item.id)}">打开管理页</button>
        </div>
      </div>`);
  }
  if (!cards.length) {
    wrap.innerHTML = "";
    wrap.classList.add("hidden");
    return;
  }
  wrap.classList.remove("hidden");
  wrap.innerHTML = cards.join("");
  wrap.querySelectorAll("[data-monitor-open-plugin]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const navId = btn.getAttribute("data-monitor-open-plugin");
      closeModal("settingsModal");
      if (navId) openPluginView(navId);
    });
  });
}

function syncPluginUiStatus(fullStatus) {
  const navItems = getPluginNavItems();
  for (const item of navItems) {
    const mod = initPluginGlobal(item);
    const slice = resolvePluginStatusSlice(fullStatus, item);
    if (mod && typeof mod.onStatusUpdate === "function") {
      try {
        mod.onStatusUpdate(fullStatus);
      } catch (err) {
        console.error(`[plugin-ui] onStatusUpdate(${item.id}) failed:`, err);
      }
    }
    if (mod && typeof mod.renderSidebarEntryStatus === "function") {
      try {
        mod.renderSidebarEntryStatus(slice);
      } catch {}
    } else {
      updateGenericPluginStatusPill(item, slice);
    }
  }
  renderMonitorPluginCards(fullStatus);
}

function syncPluginUiConfig(fullConfig) {
  if (!fullConfig || typeof fullConfig !== "object") return;
  for (const item of getPluginNavItems()) {
    const mod = initPluginGlobal(item);
    if (mod && typeof mod.onConfigUpdate === "function") {
      try {
        mod.onConfigUpdate(fullConfig);
      } catch (err) {
        console.error(`[plugin-ui] onConfigUpdate(${item.id}) failed:`, err);
      }
    }
  }
}

function notifyPluginsAutoReplyUpdated() {
  for (const item of getPluginNavItems()) {
    const mod = getPluginGlobalModule(item);
    if (mod && typeof mod.onAutoReplyUpdated === "function") {
      try {
        mod.onAutoReplyUpdated();
      } catch {}
    }
  }
}

function injectPluginStyleAsset(asset) {
  const url = String(asset?.url || "").trim();
  if (!url || state.pluginUi.loadedStyleUrls.has(url)) return;
  state.pluginUi.loadedStyleUrls.add(url);
  if (typeof document === "undefined" || !document.head) return;
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = url;
  if (asset.pluginId) link.setAttribute("data-plugin-id", String(asset.pluginId));
  if (asset.path) link.setAttribute("data-plugin-asset", String(asset.path));
  document.head.appendChild(link);
}

function injectPluginScriptAsset(asset) {
  const url = String(asset?.url || "").trim();
  if (!url || state.pluginUi.loadedScriptUrls.has(url)) return Promise.resolve();
  state.pluginUi.loadedScriptUrls.add(url);
  if (typeof document === "undefined" || !document.body) return Promise.resolve();
  return new Promise((resolve) => {
    const script = document.createElement("script");
    script.src = url;
    script.async = false;
    if (asset.pluginId) script.setAttribute("data-plugin-id", String(asset.pluginId));
    if (asset.path) script.setAttribute("data-plugin-asset", String(asset.path));
    script.onload = () => resolve();
    script.onerror = () => {
      console.warn(`[plugin-ui] failed to load plugin script: ${url}`);
      resolve();
    };
    document.body.appendChild(script);
  });
}

async function loadPluginUiManifest() {
  try {
    const resp = await fetch("/api/plugins/ui-manifest", {
      headers: { "X-Requested-With": "fetch" },
    });
    if (!resp.ok) {
      state.pluginUi.loaded = true;
      renderPluginNavSlot();
      renderPluginSettingsSlot();
      return state.pluginUi.manifest;
    }
    const data = await resp.json().catch(() => null);
    const navItems = Array.isArray(data?.navItems)
      ? data.navItems
          .filter((n) => n && typeof n === "object" && n.id)
          .slice()
          .sort((a, b) => Number(a.order ?? 100) - Number(b.order ?? 100))
      : [];
    const styles = Array.isArray(data?.styles) ? data.styles.filter((s) => s && s.url) : [];
    const scripts = Array.isArray(data?.scripts) ? data.scripts.filter((s) => s && s.url) : [];
    const settingsSections = Array.isArray(data?.settingsSections) ? data.settingsSections : [];
    const plugins = Array.isArray(data?.plugins) ? data.plugins : [];
    const endpoints =
      data?.endpoints && typeof data.endpoints === "object" && !Array.isArray(data.endpoints)
        ? { ...data.endpoints }
        : {};

    state.pluginUi.manifest = { plugins, navItems, scripts, styles, settingsSections, endpoints };
    state.pluginUi.loaded = true;

    for (const styleAsset of styles) {
      injectPluginStyleAsset(styleAsset);
    }
    for (const scriptAsset of scripts) {
      await injectPluginScriptAsset(scriptAsset);
    }
    for (const item of navItems) {
      initPluginGlobal(item);
    }

    renderPluginNavSlot();
    renderPluginSettingsSlot();
    if (state.config) syncPluginUiConfig(state.config);
    if (state.status) syncPluginUiStatus(state.status);
    if (state.activeView?.kind === "plugin") {
      renderWorkspace({ force: true });
    }
  } catch {
    state.pluginUi.loaded = true;
    renderPluginNavSlot();
    renderPluginSettingsSlot();
  }
  return state.pluginUi.manifest;
}

function resolveChannelEndpoint(kind, fallbackPath) {
  const fromStatus = state.status?.channelEndpoints?.[kind];
  const fromManifest = state.pluginUi?.manifest?.endpoints?.[kind];
  return String(fromStatus || fromManifest || fallbackPath || "").trim();
}

function mountPluginViewIntoHost(hostEl, navId) {
  if (!hostEl) return;
  const navItem = getPluginNavItems().find((n) => String(n.id) === String(navId));
  if (!navItem) {
    hostEl.innerHTML = `
      <div class="chat-pane standalone-panel-pane">
        <header class="chat-topbar" data-window-drag-region>
          <div class="topbar-left">
            ${renderMobileNavBtnHtml()}
            ${renderSidebarExpandBtnHtml()}
            <span class="topbar-title">插件视图</span>
          </div>
        </header>
        <div class="empty-state" style="margin:auto">未找到对应插件页面或该插件未启用</div>
      </div>`;
    return;
  }
  const mod = initPluginGlobal(navItem);
  if (mod && typeof mod.mount === "function") {
    mod.mount(hostEl);
  } else if (mod && typeof mod.render === "function") {
    mod.render(hostEl);
  } else if (mod && typeof mod.renderInto === "function") {
    mod.renderInto(hostEl);
  } else {
    hostEl.innerHTML = `
      <div class="chat-pane standalone-panel-pane">
        <header class="chat-topbar" data-window-drag-region>
          <div class="topbar-left">
            ${renderMobileNavBtnHtml()}
            ${renderSidebarExpandBtnHtml()}
            <span class="topbar-title">${esc(navItem.label || navItem.id)}</span>
          </div>
        </header>
        <div class="empty-state" style="margin:auto">正在加载插件界面…</div>
      </div>`;
  }
}

function openPluginView(navId, { force = false } = {}) {
  const cleanId = String(navId || "").trim();
  if (!cleanId) return;
  closeMobileDrawer();
  state.pendingSearchJump = null;
  state.splitView = false;
  state.secondaryView = null;
  state.groupMembersOpen = false;
  (window.AgentWorkbench?.suspend || window.AgentWorkbench?.close)?.();
  state.activeView = { kind: "plugin", id: cleanId };
  renderSidebar();
  renderWorkspace({ force });
}

function viewEquals(a, b) {
  return Boolean(a && b && a.kind === b.kind && a.id === b.id);
}

function isValidView(view) {
  if (!view || !view.kind || !view.id) return false;
  if (view.kind === "new") return true;
  if (view.kind === "plugin") return getPluginNavItems().some((n) => String(n.id) === String(view.id));
  if (view.kind === "inbox") return true;
  if (view.kind === "automations") return true;
  if (view.kind === "chat") return state.chats.some((c) => c.id === view.id);
  if (view.kind === "autoreply") return getMergedAutoReplyChats().some((c) => c.sessionId === view.id);
  return false;
}

function pickDefaultPrimaryView() {
  return { kind: "new", id: "new" };
}

function openInboxPage({ force = false } = {}) {
  closeMobileDrawer();
  state.pendingSearchJump = null;
  state.splitView = false;
  state.secondaryView = null;
  state.groupMembersOpen = false;
  (window.AgentWorkbench?.suspend || window.AgentWorkbench?.close)?.();
  state.activeView = { kind: "inbox", id: "inbox" };
  renderSidebar();
  renderWorkspace({ force });
}

function openAutomationsPage({ force = false } = {}) {
  closeMobileDrawer();
  state.pendingSearchJump = null;
  state.splitView = false;
  state.secondaryView = null;
  state.groupMembersOpen = false;
  (window.AgentWorkbench?.suspend || window.AgentWorkbench?.close)?.();
  state.activeView = { kind: "automations", id: "automations" };
  renderSidebar();
  renderWorkspace({ force });
}

function postNativeDesktopMessage(payload) {
  try {
    const handler = window.webkit?.messageHandlers?.nativeDesktop;
    if (handler && typeof handler.postMessage === "function") {
      handler.postMessage(payload);
      return true;
    }
  } catch {}
  return false;
}

function resolveInboxBadgeCount(source) {
  if (source && typeof source === "object") {
    const rawBadge = source.badgeCount;
    if (rawBadge !== undefined && rawBadge !== null && rawBadge !== "" && Number.isFinite(Number(rawBadge))) {
      return Math.max(0, Math.floor(Number(rawBadge)));
    }
    const rawTotal = source.total;
    if (rawTotal !== undefined && rawTotal !== null && rawTotal !== "" && Number.isFinite(Number(rawTotal))) {
      return Math.max(0, Math.floor(Number(rawTotal)));
    }
    if (Array.isArray(source.items)) {
      return source.items.length;
    }
  }
  const panelCount =
    window.WorkbenchInboxPanel?.getBadgeCount?.() ?? window.WorkbenchInboxPanel?.getTotalCount?.();
  if (panelCount !== undefined && panelCount !== null && panelCount !== "" && Number.isFinite(Number(panelCount))) {
    return Math.max(0, Math.floor(Number(panelCount)));
  }
  return null;
}

function syncSidebarInboxBadge(count) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  state.inboxCount = n;
  const badge = document.getElementById("sidebarInboxBadge");
  if (badge) {
    badge.textContent = n > 99 ? "99+" : String(n);
    badge.classList.toggle("hidden", n <= 0);
  }
  postNativeDesktopMessage({ type: "setBadgeCount", count: n });
}

const INBOX_AUTO_DECAY_TYPES = new Set(["member_error", "batch_done"]);
const INBOX_SEEN_DEBOUNCE_MS = 180;
const INBOX_SEEN_DEDUPE_MS = 1500;
const _inboxSeenLastSentAt = new Map();
let _inboxSeenTimer = null;
let _inboxSeenPendingChatId = "";

function hasInboxAutoDecayItemForChat(chatId) {
  const cid = String(chatId || "").trim();
  if (!cid) return false;
  const snap = window.WorkbenchInboxPanel?.getSnapshot?.();
  const items = Array.isArray(snap?.items) ? snap.items : [];
  return items.some(
    (item) => item && String(item.chatId || "") === cid && INBOX_AUTO_DECAY_TYPES.has(String(item.type || "")),
  );
}

function scheduleInboxChatSeen(chatId) {
  const cid = String(chatId || "").trim();
  if (!cid) return;
  const shouldNotify = Number(state.inboxCount || 0) > 0 || hasInboxAutoDecayItemForChat(cid);
  if (!shouldNotify) return;

  const now = Date.now();
  if (now - (_inboxSeenLastSentAt.get(cid) || 0) < INBOX_SEEN_DEDUPE_MS) return;

  _inboxSeenPendingChatId = cid;
  if (_inboxSeenTimer) {
    clearTimeout(_inboxSeenTimer);
  }
  _inboxSeenTimer = setTimeout(() => {
    _inboxSeenTimer = null;
    const targetId = _inboxSeenPendingChatId;
    _inboxSeenPendingChatId = "";
    if (!targetId) return;
    const isViewing =
      (state.activeView?.kind === "chat" && state.activeView.id === targetId) ||
      (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === targetId);
    if (!isViewing) return;
    const ts = Date.now();
    if (ts - (_inboxSeenLastSentAt.get(targetId) || 0) < INBOX_SEEN_DEDUPE_MS) return;
    _inboxSeenLastSentAt.set(targetId, ts);
    if (_inboxSeenLastSentAt.size > 100) {
      const oldest = _inboxSeenLastSentAt.keys().next().value;
      if (oldest) _inboxSeenLastSentAt.delete(oldest);
    }
    api("/api/inbox/seen", {
      method: "POST",
      body: JSON.stringify({ chatId: targetId }),
    })
      .then((res) => {
        const snap = res?.snapshot || res;
        if (snap && (Array.isArray(snap.items) || snap.badgeCount !== undefined)) {
          if (Array.isArray(snap.items)) {
            window.WorkbenchInboxPanel?.handleEvent?.({ type: "inbox_snapshot", snapshot: snap });
          }
          const nextBadge = resolveInboxBadgeCount(snap);
          if (nextBadge !== null) syncSidebarInboxBadge(nextBadge);
        }
      })
      .catch(() => {});
  }, INBOX_SEEN_DEBOUNCE_MS);
}

function syncSidebarAutomationsPill(activeCount) {
  const n = Math.max(0, Number(activeCount) || 0);
  state.automationsActiveCount = n;
  const pill = document.getElementById("sidebarAutomationsPill");
  if (pill) {
    const hasActive = n > 0;
    pill.textContent = hasActive ? `${n} 运行` : "";
    pill.classList.toggle("hidden", !hasActive);
    pill.classList.toggle("is-running", hasActive);
    pill.classList.toggle("is-stopped", !hasActive);
    pill.setAttribute("aria-hidden", hasActive ? "false" : "true");
  }
}

function notifyNativeDesktopForInboxItems(items = []) {
  if (!Array.isArray(items) || !items.length) return;
  for (const item of items) {
    if (!item?.id || item.dismissed) continue;
    const isCritical =
      item.priority === "critical" ||
      item.type === "pending_approval" ||
      item.type === "pending_question" ||
      item.type === "automation_failed";
    if (!isCritical) continue;
    if (state.notifiedInboxIds.has(item.id)) continue;
    state.notifiedInboxIds.add(item.id);
    if (state.notifiedInboxIds.size > 200) {
      const first = state.notifiedInboxIds.values().next().value;
      if (first) state.notifiedInboxIds.delete(first);
    }
    postNativeDesktopMessage({
      type: "notify",
      title: item.title || "待我处理",
      subtitle: item.chatTitle || item.memberLabel || "",
      body: item.summary || item.subtitle || item.title || "有新的待处理事项",
      chatId: item.chatId || "",
      itemId: item.id,
    });
  }
}

function openNewChatHome({ focus = true, workspaceId } = {}) {
  closeMobileDrawer();
  if (workspaceId !== undefined) {
    const cleanWsId = String(workspaceId || "").trim();
    if (cleanWsId === WORKSPACE_NONE) {
      state.newChat.workspaceId = WORKSPACE_NONE;
      savePref("workbench_new_chat_workspace", WORKSPACE_NONE);
    } else {
      const ws = getWorkspaceById(cleanWsId);
      state.newChat.workspaceId = ws ? ws.id : "";
      savePref("workbench_new_chat_workspace", state.newChat.workspaceId);
      if (ws && Array.isArray(ws.folders) && ws.folders.length > 0) {
        state.newChat.cwd = normalizeCwdPath(ws.folders[0]);
        savePref("workbench_new_chat_cwd", state.newChat.cwd);
      }
    }
  }
  state.splitView = false;
  state.secondaryView = null;
  state.groupMembersOpen = false;
  (window.AgentWorkbench?.suspend || window.AgentWorkbench?.close)?.();
  const alreadyHome = state.activeView?.kind === "new";
  if (!alreadyHome) {
    state.activeView = { kind: "new", id: "new" };
  }
  renderSidebar();
  renderWorkspace({ force: workspaceId !== undefined });
  if (typeof triggerPoolPrewarm === "function") {
    triggerPoolPrewarm();
  }
  if (focus && !isMobileTouchDevice()) {
    const input = document.querySelector("#primaryPane [data-composer-input]");
    if (input) {
      input.focus();
      if (!alreadyHome) {
        const len = input.value.length;
        try {
          input.setSelectionRange(len, len);
        } catch {}
      }
    }
  }
}

function pickFallbackSecondaryView(primaryView) {
  if (state.secondaryView && isValidView(state.secondaryView) && !viewEquals(state.secondaryView, primaryView)) {
    return state.secondaryView;
  }
  if (primaryView?.kind === "chat") {
    const c = state.chats.find((x) => x.id === primaryView.id);
    const linked = getLinkedSession(c);
    if (linked?.sessionId) {
      openAutoReplySessionStub(linked.sessionId, linked.sessionTitle, linked.chatType, { navigate: false });
      return { kind: "autoreply", id: linked.sessionId };
    }
  }
  const otherChat = state.chats.find((c) => c.status !== "archived" && (!primaryView || primaryView.kind !== "chat" || c.id !== primaryView.id));
  if (otherChat) return { kind: "chat", id: otherChat.id };
  const arList = getMergedAutoReplyChats().filter(
    (c) => (!state.hideNoiseGroups || !c.isNoiseOnly) && (!primaryView || primaryView.kind !== "autoreply" || c.sessionId !== primaryView.id),
  );
  if (arList.length) return { kind: "autoreply", id: arList[0].sessionId };
  const anyAr = getMergedAutoReplyChats().find(
    (c) => !primaryView || primaryView.kind !== "autoreply" || c.sessionId !== primaryView.id,
  );
  if (anyAr) return { kind: "autoreply", id: anyAr.sessionId };
  return null;
}

let searchJumpSeq = 0;
let searchNavSeq = 0;

function getActivePendingSearchJump(container, kind, id) {
  const jump = state.pendingSearchJump;
  if (!jump) return null;
  if (Date.now() > jump.expiresAt) {
    state.pendingSearchJump = null;
    return null;
  }
  const primary = document.getElementById("primaryPane");
  if (container && primary && container !== primary) return null;
  if (jump.kind !== kind || jump.id !== id) return null;
  return jump;
}

function shouldSuppressTimelineAutoScroll(container, kind, id) {
  const jump = getActivePendingSearchJump(container, kind, id);
  if (!jump) return false;
  if (!jump.applied) return true;
  return Date.now() < (jump.suppressAutoScrollUntil || 0);
}

function applySearchJumpTarget(jump) {
  if (!jump || state.pendingSearchJump !== jump) return;
  if (Date.now() > jump.expiresAt) {
    state.pendingSearchJump = null;
    return;
  }
  const primary = document.getElementById("primaryPane");
  if (!primary) return;

  let targetEl = null;
  if (jump.kind === "chat" && jump.messageId) {
    const safeId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(jump.messageId) : jump.messageId;
    targetEl = primary.querySelector(`[data-msg-id="${safeId}"]`);
  } else if (jump.kind === "autoreply" && jump.entryId) {
    const safeId = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(jump.entryId) : jump.entryId;
    if (jump.role === "reply" || jump.role === "incoming") {
      targetEl = primary.querySelector(`[data-audit-id="${safeId}"][data-audit-role="${jump.role}"]`);
    }
    if (!targetEl) {
      targetEl = primary.querySelector(`[data-audit-id="${safeId}"]`);
    }
  }

  if (!targetEl) {
    const timeline = primary.querySelector("[data-timeline-scroll]");
    if (timeline) timeline.scrollTop = timeline.scrollHeight;
    state.pendingSearchJump = null;
    return;
  }

  jump.applied = true;
  jump.suppressAutoScrollUntil = Date.now() + 750;

  if (jump.kind === "chat") {
    revealMessageElement(targetEl, jump.id);
  } else if (jump.kind === "autoreply") {
    revealMessageElement(targetEl, `ar:${jump.id}`);
  }

  try {
    targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
  } catch {
    targetEl.scrollIntoView();
  }
  targetEl.classList.remove("search-jump-highlight");
  void targetEl.offsetWidth;
  targetEl.classList.add("search-jump-highlight");

  const token = jump.token;
  setTimeout(() => {
    targetEl.classList.remove("search-jump-highlight");
    if (state.pendingSearchJump?.token === token) {
      state.pendingSearchJump = null;
    }
  }, 2400);
}

async function navigateToSearchMatch({ kind, id, messageId = "", entryId = "", role = "", query = "" } = {}) {
  const navKind = kind === "collab" ? "chat" : kind;
  const targetId = String(id || "").trim();
  const targetMsgId = String(messageId || "").trim();
  const targetEntryId = String(entryId || "").trim();
  const targetRole = String(role || "").trim();
  if (!navKind || !targetId) return;
  const navSeq = ++searchNavSeq;

  if (navKind === "chat") {
    let chat = state.chats.find((c) => c.id === targetId);
    if (!chat || chat._summary || (targetMsgId && !(chat.timeline || []).some((m) => m.id === targetMsgId))) {
      try {
        const res = await api(`/api/chats/${encodeURIComponent(targetId)}`);
        if (navSeq !== searchNavSeq) return;
        if (res?.chat) {
          upsertChatInState(res.chat);
          chat = res.chat;
        }
      } catch {
        try {
          const listRes = await api("/api/chats");
          if (navSeq !== searchNavSeq) return;
          if (Array.isArray(listRes?.chats)) {
            state.chats = listRes.chats;
            syncBrowserWatchesFromChatList(state.chats);
            chat = state.chats.find((c) => c.id === targetId);
          }
        } catch {}
      }
    }
    if (navSeq !== searchNavSeq) return;
    if (!chat) {
      showToast("未找到该协作对话，可能已被删除", true);
      return;
    }

    if (targetMsgId) {
      const targetMsg = (chat.timeline || []).find((m) => m.id === targetMsgId);
      const isSubOnlyMsg = targetMsg && !shouldShowInMainTimeline(chat, targetMsg);
      if (isSubOnlyMsg && window.AgentWorkbench?.openRoleMessages) {
        let targetRoleId = "";
        if (targetMsg.kind === "member" && targetMsg.sender?.memberId) {
          targetRoleId = targetMsg.sender.memberId;
        } else if (targetMsg.kind === "owner") {
          targetRoleId = getOwnerMessageTargets(chat, targetMsg).subTargets[0]?.memberId || "";
        } else if (targetMsg.kind === "system") {
          targetRoleId = classifySystemEventForSubRoles(chat, targetMsg).targetMemberIds[0] || "";
        }
        navigateTo({ kind: "chat", id: targetId }, { force: true });
        requestAnimationFrame(() => {
          window.AgentWorkbench?.openRoleMessages?.(targetId, targetRoleId, { messageId: targetMsgId });
        });
        return;
      }
      if (state.chatMemberFilter.get(targetId)) {
        state.chatMemberFilter.delete(targetId);
      }
    }

    const jump = targetMsgId
      ? {
          token: ++searchJumpSeq,
          kind: "chat",
          id: targetId,
          messageId: targetMsgId,
          entryId: "",
          role: targetRole,
          query: String(query || ""),
          applied: false,
          suppressAutoScrollUntil: 0,
          expiresAt: Date.now() + 2600,
        }
      : null;
    state.pendingSearchJump = jump;

    navigateTo({ kind: "chat", id: targetId }, { force: true });
    if (jump) {
      requestAnimationFrame(() => applySearchJumpTarget(jump));
    }
    return;
  }

  if (navKind === "autoreply") {
    let arChat = getMergedAutoReplyChats().find((c) => c.sessionId === targetId);
    const needsEntry = (c) => !c || (targetEntryId && !(c.entries || []).some((e) => e.id === targetEntryId));
    if (needsEntry(arChat)) {
      try {
        const res = await api("/api/autoreply-chats");
        if (navSeq !== searchNavSeq) return;
        if (Array.isArray(res?.chats)) {
          state.autoReplyChats = res.chats;
        }
      } catch {}
      arChat = getMergedAutoReplyChats().find((c) => c.sessionId === targetId);
    }
    if (needsEntry(arChat)) {
      try {
        const auditRes = await api(`/api/audit?sessionId=${encodeURIComponent(targetId)}&limit=5000`);
        if (navSeq !== searchNavSeq) return;
        const fetched = Array.isArray(auditRes?.entries) ? auditRes.entries : [];
        if (fetched.length) {
          _setBoundedMapEntry(state.autoReplyHistoryCache, targetId, [...fetched].reverse(), _AR_HISTORY_CACHE_MAX);
          arChat = getMergedAutoReplyChats().find((c) => c.sessionId === targetId);
        }
      } catch {}
    }
    if (navSeq !== searchNavSeq) return;
    if (!arChat) {
      openAutoReplySessionStub(targetId, targetId, "", { navigate: false });
    }

    const jump = targetEntryId
      ? {
          token: ++searchJumpSeq,
          kind: "autoreply",
          id: targetId,
          messageId: "",
          entryId: targetEntryId,
          role: targetRole,
          query: String(query || ""),
          applied: false,
          suppressAutoScrollUntil: 0,
          expiresAt: Date.now() + 2600,
        }
      : null;
    state.pendingSearchJump = jump;

    navigateTo({ kind: "autoreply", id: targetId }, { force: true });
    if (jump) {
      requestAnimationFrame(() => applySearchJumpTarget(jump));
    }
  }
}

function navigateTo(view, { force = false } = {}) {
  if (!view || !view.kind || !view.id) return;
  closeMobileDrawer();
  if (view.kind === "new") {
    state.pendingSearchJump = null;
    openNewChatHome({ focus: true });
    return;
  }
  if (view.kind === "plugin") {
    openPluginView(view.id, { force });
    return;
  }
  if (state.pendingSearchJump && (state.pendingSearchJump.kind !== view.kind || state.pendingSearchJump.id !== view.id)) {
    state.pendingSearchJump = null;
  }
  const prev = state.activeView;
  if (state.splitView && viewEquals(view, state.secondaryView) && prev && !viewEquals(prev, view)) {
    state.secondaryView = prev;
  }
  state.activeView = { kind: view.kind, id: view.id };
  if (view.kind === "chat") {
    const c = state.chats.find((x) => x.id === view.id);
    if (c && c.unreadCount > 0) {
      c.unreadCount = 0;
      api(`/api/chats/${encodeURIComponent(c.id)}/read`, { method: "POST" }).catch(() => {});
    }
    if (c?._summary && typeof ensureChatHydrated === "function") {
      void ensureChatHydrated(c.id);
    }
    scheduleInboxChatSeen(view.id);
  }
  renderSidebar();
  renderWorkspace({ force });
}

function toggleSplitView(nextVal) {
  if (isMobileViewport()) {
    if (state.splitView) {
      state.splitView = false;
      state.secondaryView = null;
      renderSidebar();
      renderWorkspace({ force: true });
    }
    return;
  }
  const want = typeof nextVal === "boolean" ? nextVal : !state.splitView;
  if (want) {
    const sec = pickFallbackSecondaryView(state.activeView);
    if (!sec) {
      showToast("暂无其他可分屏对照的对话");
      return;
    }
    state.secondaryView = sec;
    state.groupMembersOpen = false;
    (window.AgentWorkbench?.suspend || window.AgentWorkbench?.close)?.();
  }
  state.splitView = want;
  renderSidebar();
  renderWorkspace({ force: true });
}

function openInSplitView(view) {
  if (!view || !view.kind || !view.id) return;
  if (isMobileViewport()) {
    navigateTo(view, { force: true });
    return;
  }
  if (!state.activeView) {
    navigateTo(view, { force: true });
    return;
  }
  if (viewEquals(view, state.activeView)) {
    toggleSplitView(true);
    return;
  }
  state.secondaryView = { kind: view.kind, id: view.id };
  state.splitView = true;
  state.groupMembersOpen = false;
  (window.AgentWorkbench?.suspend || window.AgentWorkbench?.close)?.();
  if (view.kind === "chat") {
    const c = state.chats.find((x) => x.id === view.id);
    if (c && c.unreadCount > 0) {
      c.unreadCount = 0;
      api(`/api/chats/${encodeURIComponent(c.id)}/read`, { method: "POST" }).catch(() => {});
    }
    if (c?._summary && typeof ensureChatHydrated === "function") {
      void ensureChatHydrated(c.id);
    }
    scheduleInboxChatSeen(view.id);
  }
  renderSidebar();
  renderWorkspace({ force: true });
}

// ==================== Status & Settings Modal ====================

function renderStatus() {
  const s = state.status;
  if (!s) return;
  window.WorkbenchMemoryPanel?.onStatusUpdate?.(s);
  window.AgentWorkbench?.onStatusUpdate?.(s);
  if (s.inbox && typeof s.inbox === "object") {
    const inboxBadge = resolveInboxBadgeCount(s.inbox);
    if (inboxBadge !== null) syncSidebarInboxBadge(inboxBadge);
  }
  syncPluginUiStatus(s);

  const dot = document.getElementById("globalStatusDot");
  const text = document.getElementById("globalStatusText");
  const pauseBtn = document.getElementById("btnTogglePause");
  const startStopBtn = document.getElementById("btnStartStop");
  const hostRestartBtn = document.getElementById("btnChannelHostRestart");
  const activePluginChannels = getPluginNavItems()
    .map((item) => ({ item, slice: resolvePluginStatusSlice(s, item) }))
    .filter(({ slice }) => Boolean(slice?.running));
  const pluginChannelRunning = activePluginChannels.length > 0;
  const firstActivePlugin = activePluginChannels[0] || null;

  if (hostRestartBtn) {
    const supportsHostRestart = Boolean(s.channelCapabilities?.hostRestart || s.capabilities?.hostRestart);
    hostRestartBtn.classList.toggle("hidden", !supportsHostRestart);
  }

  dot.className = "status-dot";
  pauseBtn.classList.remove("paused");
  if (!s.running && !pluginChannelRunning) {
    dot.classList.add("green");
    text.textContent = "本地就绪";
    pauseBtn.disabled = true;
    pauseBtn.innerHTML = SVG.pause;
    pauseBtn.title = "暂停 / 恢复自动回复";
    startStopBtn.textContent = "启动服务";
  } else if (!s.running && pluginChannelRunning && firstActivePlugin) {
    const ps = firstActivePlugin.slice;
    const pName = firstActivePlugin.item.label || "插件通道";
    const pIssue = Boolean(ps?.lastError && !ps?.connected);
    if (s.paused) {
      dot.classList.add("amber");
      text.textContent = `${pName}已暂停`;
      pauseBtn.disabled = false;
      pauseBtn.innerHTML = SVG.play;
      pauseBtn.classList.add("paused");
      pauseBtn.title = "恢复自动回复";
    } else if (pIssue) {
      dot.classList.add("red");
      text.textContent = `${pName}异常`;
      pauseBtn.disabled = false;
      pauseBtn.innerHTML = SVG.pause;
      pauseBtn.title = "暂停自动回复";
    } else {
      dot.classList.add("green");
      text.textContent = `${pName}运行中`;
      pauseBtn.disabled = false;
      pauseBtn.innerHTML = SVG.pause;
      pauseBtn.title = "暂停自动回复";
    }
    startStopBtn.textContent = "启动服务";
  } else if (!s.connected) {
    dot.classList.add("amber");
    text.textContent = "通道未连接";
    pauseBtn.disabled = false;
    pauseBtn.innerHTML = s.paused ? SVG.play : SVG.pause;
    if (s.paused) pauseBtn.classList.add("paused");
    pauseBtn.title = s.paused ? "恢复自动回复" : "暂停自动回复";
    startStopBtn.textContent = "停止服务";
  } else if (s.paused) {
    dot.classList.add("amber");
    text.textContent = "已暂停";
    pauseBtn.disabled = false;
    pauseBtn.innerHTML = SVG.play;
    pauseBtn.classList.add("paused");
    pauseBtn.title = "恢复自动回复";
    startStopBtn.textContent = "停止服务";
  } else {
    dot.classList.add("green");
    text.textContent = "在线";
    pauseBtn.disabled = false;
    pauseBtn.innerHTML = SVG.pause;
    pauseBtn.title = "暂停自动回复";
    startStopBtn.textContent = "停止服务";
  }

  const acc = s.account || {};
  const accountLabel = acc.myDisplayName || acc.myUserName || acc.myUserId || "本地模式";
  const sidebarAccEl = document.getElementById("sidebarAccount");
  if (sidebarAccEl) {
    sidebarAccEl.textContent = accountLabel;
  }

  const rt = s.runtime && typeof s.runtime === "object" ? s.runtime : null;
  const isDev = Boolean(rt && (rt.mode === "dev" || rt.isDev));
  const envBadge = document.getElementById("envModeBadge");
  const footerDevBadge = document.getElementById("footerDevBadge");
  const footerStatusBtn = document.getElementById("btnFooterStatus");
  const configHint = document.getElementById("configToolbarHint");
  const runtimeBar = document.getElementById("runtimeInfoBar");

  if (footerStatusBtn) {
    const tipParts = [
      acc.myUserId ? `账号：${accountLabel} (${acc.myUserId})` : `模式：${accountLabel}`,
      rt
        ? isDev
          ? `开发版本 :${rt.port || 18766}`
          : rt.bundled
            ? `构建版本${rt.version ? ` v${rt.version}` : ""}`
            : `源码模式 :${rt.port || 18765}`
        : "",
      "点击查看运行监控与日志",
    ].filter(Boolean);
    footerStatusBtn.title = tipParts.join(" · ");
  }

  if (rt) {
    document.body.classList.toggle("env-dev", isDev);
    document.title = isDev ? `[DEV] Agent Workbench (:${rt.port || 18766})` : "Agent Workbench";
    if (footerDevBadge) {
      footerDevBadge.classList.toggle("hidden", !isDev);
      if (isDev) {
        footerDevBadge.title = `开发版本 · 端口 ${rt.port || 18766}${rt.dataDir ? ` · 数据目录 ${rt.dataDir}` : ""}`;
      }
    }
    if (envBadge) {
      envBadge.classList.remove("dev", "release");
      if (isDev) {
        envBadge.textContent = "DEV";
        envBadge.classList.add("dev");
        envBadge.classList.remove("hidden");
        envBadge.title = `开发版本 · 端口 ${rt.port || 18766} · 数据目录 ${rt.dataDir || ""}`;
      } else {
        envBadge.classList.add("hidden");
      }
    }
    if (configHint) {
      configHint.textContent = isDev
        ? `开发隔离模式：保存到 ${rt.configPath || ".dev-runtime/config.json"}（不影响构建版）`
        : "保存后直接写入 config.json 并实时热生效";
    }
    if (runtimeBar) {
      runtimeBar.classList.remove("hidden", "dev");
      if (isDev) runtimeBar.classList.add("dev");
      const modeLabel = isDev ? "开发版本 (Dev)" : rt.bundled ? "构建版本 (Release · 独立打包)" : "源码直跑 (Release)";
      const items = [
        `<span class="runtime-info-item"><span class="runtime-info-key">账号</span><span class="runtime-info-val">${esc(accountLabel)}${acc.myUserId ? ` (${esc(acc.myUserId)})` : ""}</span></span>`,
        `<span class="runtime-info-item"><span class="runtime-info-key">模式</span><strong class="runtime-info-val">${esc(modeLabel)}</strong></span>`,
        `<span class="runtime-info-item"><span class="runtime-info-key">地址</span><span class="runtime-info-val mono">${esc(`${rt.host || "127.0.0.1"}:${rt.port || ""}`)}${rt.pid ? ` (PID ${esc(rt.pid)})` : ""}</span></span>`,
        `<span class="runtime-info-item" title="${esc(rt.codeDir || "")}"><span class="runtime-info-key">代码</span><span class="runtime-info-val mono">${esc(rt.codeDir || "")}</span></span>`,
        `<span class="runtime-info-item" title="${esc(rt.dataDir || "")}"><span class="runtime-info-key">数据</span><span class="runtime-info-val mono">${esc(rt.dataDir || "")}</span></span>`,
      ];
      if (rt.buildTime) {
        items.push(`<span class="runtime-info-item"><span class="runtime-info-key">构建</span><span class="runtime-info-val mono">${esc(rt.buildTime)}</span></span>`);
      }
      const nextRuntimeHtml = items.join("");
      if (runtimeBar.innerHTML !== nextRuntimeHtml) runtimeBar.innerHTML = nextRuntimeHtml;
    }
  } else {
    document.body.classList.remove("env-dev");
    if (footerDevBadge) footerDevBadge.classList.add("hidden");
    if (envBadge) envBadge.classList.add("hidden");
    if (runtimeBar) runtimeBar.classList.add("hidden");
  }

  const statCdpEl = document.getElementById("statCdp");
  const nextStatCdpHtml = s.connected
    ? `<span style="color:var(--green)">已连接</span> <span class="muted mono" style="font-size:11px">${esc(s.transportMode)}</span>`
    : `<span style="color:var(--red-fg)">未连接</span>`;
  if (statCdpEl.innerHTML !== nextStatCdpHtml) statCdpEl.innerHTML = nextStatCdpHtml;
  document.getElementById("statCdpMeta").textContent = s.lastError
    ? s.lastError
    : acc.myUserId
      ? `${acc.myDisplayName || acc.myUserName} (${acc.myUserId})`
      : "未配置外部通道（纯本地协作模式）";

  const pool = s.agent?.pool || {};
  document.getElementById("statPool").textContent = pool.enabled
    ? pool.standbyReady
      ? "Standby 就绪"
      : pool.standbyAlive
        ? "预热中..."
        : "待预热"
    : "已关闭";
  document.getElementById("statPoolMeta").textContent = `${s.agent?.model || "默认"} · 热会话 ${pool.warmCount || 0}/${pool.maxWarmSessions || 0}`;

  const st = s.stats || {};
  document.getElementById("statCounts").textContent = `${st.replied || 0} / ${st.skipped || 0} / ${st.errors || 0}`;
  document.getElementById("statCountsMeta").textContent = `总计 ${st.received || 0} · 暂停 ${st.paused || 0} · 手动 ${st.manualDispatches || 0}`;

  const cfg = s.configSummary || {};
  const flags = [];
  flags.push(cfg.allowAllSessions ? "全部会话" : `白名单(${cfg.allowedSessions?.length || 0})`);
  if (cfg.groupOnlyMrReview) flags.push("群仅MR/代码咨询");
  if (cfg.pinnedGroupTriageEnabled || cfg.dmTriageEnabled || cfg.botTriageEnabled) {
    const scope = [
      cfg.pinnedGroupTriageEnabled ? (cfg.groupOnlyMrReview ? "群MR/咨询" : `置顶群(${cfg.pinnedGroupCount || 0})`) : "",
      cfg.dmTriageEnabled ? "私聊" : "",
      cfg.botTriageEnabled ? "机器人" : "",
    ]
      .filter(Boolean)
      .join("+");
    flags.push(`${scope}AI`);
  }
  if (cfg.topicFilterEnabled) flags.push("主题门控");
  if (cfg.humanGuardEnabled) flags.push("本人保护");
  document.getElementById("statGuard").textContent = flags.slice(0, 2).join(" · ") || "默认";
  document.getElementById("statGuardMeta").textContent = [
    cfg.groupOnlyMrReview ? "群聊仅接MR/代码咨询" : "",
    cfg.pinnedGroupTriageEnabled || cfg.dmTriageEnabled || cfg.botTriageEnabled
      ? `${[
          cfg.pinnedGroupTriageEnabled ? (cfg.groupOnlyMrReview ? "群MR/咨询" : `置顶群(${cfg.pinnedGroupCount || 0})`) : "",
          cfg.dmTriageEnabled ? "私聊" : "",
          cfg.botTriageEnabled ? "机器人→协作群" : "",
        ]
          .filter(Boolean)
          .join("+")}走快速模型`
      : "走关键词正则",
    cfg.humanGuardEnabled ? "保护本人发言" : "不保护本人",
  ]
    .filter(Boolean)
    .join(" · ");

  const pinnedBadge = document.getElementById("pinnedGroupsBadge");
  if (pinnedBadge) {
    const groups = cfg.pinnedGroups || [];
    const mrPrefix = cfg.groupOnlyMrReview
      ? "已启用「群聊 @我 仅回复 MR 评审与代码/功能问题咨询」（需求派发等其余消息自动跳过） · "
      : "";
    if (groups.length > 0) {
      const names = groups.map((g) => g.title || g.id).slice(0, 6).join("、");
      const more = groups.length > 6 ? ` 等 ${groups.length} 个` : "";
      pinnedBadge.textContent = `${mrPrefix}已同步 ${groups.length} 个通道置顶群（${cfg.pinnedGroupTriageModel || "默认快速模型"}）：${names}${more}`;
    } else {
      pinnedBadge.textContent = s.connected
        ? `${mrPrefix}当前未检测到通道置顶群`
        : `${mrPrefix}未连接外部通道（安装通道插件并连接后自动同步置顶群列表）`;
    }
  }

  const warmList = pool.warmConversations || [];
  document.getElementById("warmPoolSummary").textContent = `${warmList.length} / ${pool.maxWarmSessions || 0}`;
  const warmWrap = document.getElementById("warmPoolList");
  if (!warmList.length) {
    warmWrap.className = "compact-list empty-state";
    warmWrap.textContent = pool.standbyReady
      ? "暂无复用进程（空白 Standby 已预热）"
      : "暂无热池进程";
  } else {
    warmWrap.className = "compact-list";
    warmWrap.innerHTML = warmList
      .map(
        (w) => `
      <div class="compact-row">
        <div class="compact-row-main">
          <div class="mono truncate">${esc(w.conversationId)}</div>
          <div class="muted" style="font-size:11px">轮次 ${w.turnCount} · ${fmtAgo(w.lastUsedAt)}</div>
        </div>
        <span class="tag ${w.alive ? "tag-green" : "tag-red"}">${w.alive ? "存活" : "断开"}</span>
      </div>`,
      )
      .join("");
  }

  renderSidebar();
}

// ==================== Workspace Grouping & Multi-Folder Management ====================

function isPathInsideFolder(targetPath, folderPath) {
  const t = normalizeCwdPath(targetPath);
  const f = normalizeCwdPath(folderPath);
  if (!t || !f) return false;
  if (t === f) return true;
  if (f === "/") return t.startsWith("/");
  return t.startsWith(`${f}/`);
}

function getWorkspaceById(wsId) {
  if (!wsId) return null;
  return (state.workspaces || []).find((w) => w.id === wsId) || null;
}

function getWorkspaceFolderEntries(ws) {
  if (!ws) return [];
  const metaByPath = new Map();
  if (Array.isArray(ws.folderMeta)) {
    for (const m of ws.folderMeta) {
      if (!m || !m.path) continue;
      const np = normalizeCwdPath(m.path);
      if (!np) continue;
      metaByPath.set(np, {
        path: np,
        name: String(m.name || "").trim() || shortDirLabel(np),
        exists: m.exists !== false,
      });
    }
  }
  const folders = Array.isArray(ws.folders) ? ws.folders : [];
  const seen = new Set();
  const out = [];
  for (const raw of folders) {
    const np = normalizeCwdPath(raw);
    if (!np || seen.has(np)) continue;
    seen.add(np);
    const m = metaByPath.get(np);
    out.push(
      m || {
        path: np,
        name: shortDirLabel(np),
        exists: true,
      },
    );
  }
  return out;
}

function formatWorkspaceFoldersTooltip(ws) {
  if (!ws) return "";
  const entries = getWorkspaceFolderEntries(ws);
  if (!entries.length) return `${ws.name}（尚未添加文件夹）`;
  const lines = entries.map((e) => `• ${e.path}${e.exists === false ? "（路径不存在）" : ""}`);
  return `${ws.name} · ${entries.length} 个目录\n${lines.join("\n")}`;
}

function resolveChatWorkspaceMeta(chat) {
  if (!chat || !Array.isArray(state.workspaces) || !state.workspaces.length) {
    return { workspace: null, matchedBy: chat?.workspaceId === WORKSPACE_NONE ? "explicit_none" : "none" };
  }
  if (chat.workspaceId === WORKSPACE_NONE) {
    return { workspace: null, matchedBy: "explicit_none" };
  }
  if (chat.workspaceId) {
    const explicit = getWorkspaceById(chat.workspaceId);
    if (explicit) return { workspace: explicit, matchedBy: "explicit" };
  }
  const mod = (chat.members || []).find((m) => m.role === "moderator") || chat.members?.[0];
  const chatCwd = normalizeCwdPath(chat.defaultCwd || mod?.effectiveCwd || "");
  if (!chatCwd) return { workspace: null, matchedBy: "none" };
  let bestWs = null;
  let bestLen = -1;
  for (const ws of state.workspaces) {
    for (const folder of ws.folders || []) {
      const nf = normalizeCwdPath(folder);
      if (isPathInsideFolder(chatCwd, nf) && nf.length > bestLen) {
        bestLen = nf.length;
        bestWs = ws;
      }
    }
  }
  return bestWs ? { workspace: bestWs, matchedBy: "cwd" } : { workspace: null, matchedBy: "none" };
}

function resolveChatWorkspace(chat) {
  return resolveChatWorkspaceMeta(chat).workspace;
}

function persistCollapsedWorkspaces() {
  savePref("workbench_collapsed_workspaces", JSON.stringify(state.collapsedWorkspaces || {}));
}

function toggleWorkspaceCollapsed(wsKey) {
  if (!wsKey) return;
  if (!state.collapsedWorkspaces || typeof state.collapsedWorkspaces !== "object") {
    state.collapsedWorkspaces = {};
  }
  if (state.collapsedWorkspaces[wsKey]) {
    delete state.collapsedWorkspaces[wsKey];
  } else {
    state.collapsedWorkspaces[wsKey] = true;
  }
  persistCollapsedWorkspaces();
  renderSidebar();
}

function uncollapseWorkspace(wsKey) {
  if (!wsKey || !state.collapsedWorkspaces?.[wsKey]) return;
  delete state.collapsedWorkspaces[wsKey];
  persistCollapsedWorkspaces();
}

function applyWorkspacesFromServer(list) {
  state.workspaces = Array.isArray(list) ? list : [];
  if (
    state.newChat.workspaceId &&
    state.newChat.workspaceId !== WORKSPACE_NONE &&
    !getWorkspaceById(state.newChat.workspaceId)
  ) {
    state.newChat.workspaceId = "";
    savePref("workbench_new_chat_workspace", "");
  }
  renderSidebar();
  renderWorkspace();
}

function parseManualFolderPaths(rawText) {
  return String(rawText || "")
    .split(/[\r\n,，;]+/)
    .map((part) => part.trim().replace(/^["']+|["']+$/g, "").trim())
    .map((p) => normalizeCwdPath(p))
    .filter(Boolean);
}

function openWorkspaceModal({ workspaceId = "", initialFolders = [], onCreated = null } = {}) {
  const existing = workspaceId ? getWorkspaceById(workspaceId) : null;
  const wm = state.workspaceModal;
  wm.mode = existing ? "edit" : "create";
  wm.workspaceId = existing ? existing.id : "";
  wm.name = existing ? existing.name || "" : "";
  wm.color = existing ? existing.color || "" : "";
  wm.folders = [];
  wm.folderMeta = new Map();
  wm.saving = false;
  wm.picking = false;
  wm.onCreated = typeof onCreated === "function" ? onCreated : null;

  if (existing) {
    for (const entry of getWorkspaceFolderEntries(existing)) {
      wm.folders.push(entry.path);
      wm.folderMeta.set(entry.path, entry);
    }
  } else {
    for (const p of initialFolders || []) {
      const np = normalizeCwdPath(p);
      if (np && !wm.folders.includes(np)) wm.folders.push(np);
    }
  }

  const nameInput = document.getElementById("wsModalName");
  if (nameInput) nameInput.value = wm.name;
  const manualInput = document.getElementById("wsFolderManualInput");
  if (manualInput) manualInput.value = "";
  const instrEl = document.getElementById("wsModalInstructions");
  if (instrEl) instrEl.value = existing?.instructions || "";
  const defModelEl = document.getElementById("wsModalDefaultModel");
  if (defModelEl) defModelEl.value = existing?.defaultModel || "";
  const defPermEl = document.getElementById("wsModalDefaultPermissionMode");
  if (defPermEl) defPermEl.value = existing?.defaultPermissionMode || "";
  const defPreviewEl = document.getElementById("wsModalDefaultPreviewCmd");
  if (defPreviewEl) defPreviewEl.value = existing?.defaultPreviewCommand || existing?.defaultPreviewCmd || "";

  renderWorkspaceModal();
  openModal("workspaceModal");
  setTimeout(() => nameInput?.focus(), 30);
}

function renderWorkspaceModal() {
  const wm = state.workspaceModal;
  const titleEl = document.getElementById("wsModalTitle");
  if (titleEl) titleEl.textContent = wm.mode === "edit" ? "编辑工作区" : "新建工作区";

  const saveBtn = document.getElementById("btnWsSave");
  if (saveBtn) {
    saveBtn.disabled = wm.saving;
    saveBtn.textContent = wm.saving
      ? "保存中..."
      : wm.mode === "edit"
        ? "保存更改"
        : "创建工作区";
  }

  const delBtn = document.getElementById("btnWsDelete");
  if (delBtn) {
    delBtn.classList.toggle("hidden", wm.mode !== "edit");
    delBtn.disabled = wm.saving;
  }

  const pickBtn = document.getElementById("btnWsPickFolders");
  if (pickBtn) {
    pickBtn.disabled = wm.picking || wm.saving;
    const span = pickBtn.querySelector("span");
    if (span) span.textContent = wm.picking ? "选择中..." : "选择文件夹…";
  }

  const countEl = document.getElementById("wsModalFolderCount");
  if (countEl) countEl.textContent = `${wm.folders.length} 目录`;

  const colorWrap = document.getElementById("wsModalColorDots");
  if (colorWrap) {
    colorWrap.innerHTML = WORKSPACE_COLORS.map((c) => {
      const active = (wm.color || "") === c.value;
      return `<button type="button" class="ws-color-dot-btn ${active ? "active" : ""}" data-ws-pick-color="${esc(c.value)}" style="--ws-dot-swatch:${esc(c.swatch)}" role="radio" aria-checked="${active}" title="${esc(c.label)}" aria-label="${esc(c.label)}"></button>`;
    }).join("");
  }

  const listEl = document.getElementById("wsModalFolderList");
  if (listEl) {
    if (!wm.folders.length) {
      listEl.innerHTML = `<div class="ws-folder-empty">暂未添加文件夹，点击上方「选择文件夹…」可一次多选，或在下方粘贴路径</div>`;
    } else {
      listEl.innerHTML = wm.folders
        .map((folderPath, idx) => {
          const meta = wm.folderMeta.get(folderPath);
          const name = meta?.name || shortDirLabel(folderPath);
          const missing = meta && meta.exists === false;
          return `
          <div class="ws-folder-row">
            <span class="ws-folder-row-icon" aria-hidden="true">${SVG.folder}</span>
            <div class="ws-folder-row-main">
              <div class="ws-folder-row-top">
                <span class="ws-folder-row-name">${esc(name)}</span>
                ${idx === 0 ? '<span class="ws-folder-tag">首目录</span>' : ""}
                ${missing ? '<span class="ws-folder-tag is-missing" title="本地未找到该路径">路径不存在</span>' : ""}
              </div>
              <div class="ws-folder-row-path mono" title="${esc(folderPath)}">${esc(folderPath)}</div>
            </div>
            <button type="button" class="icon-btn" data-ws-remove-folder="${esc(folderPath)}" title="移除此文件夹" aria-label="移除文件夹">${SVG.close}</button>
          </div>`;
        })
        .join("");
    }
  }
}

function appendDraftFoldersToWorkspaceModal(paths) {
  const wm = state.workspaceModal;
  const incoming = Array.isArray(paths) ? paths : [];
  let added = 0;
  for (const raw of incoming) {
    const np = normalizeCwdPath(raw);
    if (!np || wm.folders.includes(np)) continue;
    wm.folders.push(np);
    added++;
  }
  const nameInput = document.getElementById("wsModalName");
  if (added > 0 && nameInput && !nameInput.value.trim() && wm.folders.length > 0) {
    nameInput.value = shortDirLabel(wm.folders[0]);
    wm.name = nameInput.value;
  }
  renderWorkspaceModal();
  return added;
}

async function pickFoldersForWorkspaceModal() {
  const wm = state.workspaceModal;
  if (wm.picking) return;
  wm.picking = true;
  renderWorkspaceModal();
  try {
    const res = await api("/api/workspaces/pick-folder", { method: "POST", body: "{}" });
    if (res?.canceled) return;
    const picked = Array.isArray(res?.paths) ? res.paths : res?.path ? [res.path] : [];
    if (!picked.length) return;
    const added = appendDraftFoldersToWorkspaceModal(picked);
    showToast(added > 0 ? `已添加 ${added} 个文件夹` : "所选文件夹均已在列表中");
  } catch (err) {
    showToast(`系统目录选择不可用，请手动粘贴路径（${err.message}）`, true);
  } finally {
    wm.picking = false;
    renderWorkspaceModal();
  }
}

function addManualFoldersFromInput() {
  const input = document.getElementById("wsFolderManualInput");
  if (!input) return;
  const paths = parseManualFolderPaths(input.value);
  if (!paths.length) {
    showToast("请输入有效的文件夹路径", true);
    input.focus();
    return;
  }
  const added = appendDraftFoldersToWorkspaceModal(paths);
  input.value = "";
  showToast(added > 0 ? `已添加 ${added} 个文件夹` : "输入的文件夹均已在列表中");
  input.focus();
}

async function saveWorkspaceModal() {
  const wm = state.workspaceModal;
  if (wm.saving) return;
  const manualInput = document.getElementById("wsFolderManualInput");
  if (manualInput && manualInput.value.trim()) {
    appendDraftFoldersToWorkspaceModal(parseManualFolderPaths(manualInput.value));
    manualInput.value = "";
  }
  const nameInput = document.getElementById("wsModalName");
  const name = (nameInput?.value || "").trim();
  if (!name) {
    showToast("请输入工作区名称", true);
    nameInput?.focus();
    return;
  }

  wm.saving = true;
  renderWorkspaceModal();
  try {
    const payload = {
      name,
      folders: [...wm.folders],
      color: wm.color || "",
      instructions: (document.getElementById("wsModalInstructions")?.value || "").trim(),
      defaultModel: (document.getElementById("wsModalDefaultModel")?.value || "").trim(),
      defaultPermissionMode: (document.getElementById("wsModalDefaultPermissionMode")?.value || "").trim(),
      defaultPreviewCommand: (document.getElementById("wsModalDefaultPreviewCmd")?.value || "").trim(),
    };
    const res =
      wm.mode === "edit" && wm.workspaceId
        ? await api(`/api/workspaces/${encodeURIComponent(wm.workspaceId)}`, {
            method: "PATCH",
            body: JSON.stringify(payload),
          })
        : await api("/api/workspaces", {
            method: "POST",
            body: JSON.stringify(payload),
          });
    if (Array.isArray(res?.workspaces)) {
      applyWorkspacesFromServer(res.workspaces);
    } else if (res?.workspace) {
      const idx = state.workspaces.findIndex((w) => w.id === res.workspace.id);
      if (idx >= 0) state.workspaces[idx] = res.workspace;
      else state.workspaces.push(res.workspace);
      applyWorkspacesFromServer(state.workspaces);
    }
    const createdOrUpdated = res?.workspace || null;
    const cb = wm.onCreated;
    wm.onCreated = null;
    closeModal("workspaceModal");
    showToast(wm.mode === "edit" ? `已保存工作区「${name}」` : `已创建工作区「${name}」`);
    if (createdOrUpdated && cb) {
      await cb(createdOrUpdated);
    }
  } catch (err) {
    showToast(`保存工作区失败: ${err.message}`, true);
  } finally {
    wm.saving = false;
    renderWorkspaceModal();
  }
}

async function deleteWorkspaceFromModal() {
  const wm = state.workspaceModal;
  if (wm.mode !== "edit" || !wm.workspaceId || wm.saving) return;
  const ws = getWorkspaceById(wm.workspaceId);
  const label = ws?.name || wm.name || wm.workspaceId;
  if (!confirm(`确定删除工作区「${label}」吗？\n该工作区下的协作对话不会被删除，将自动移至「未分组」。`)) return;

  wm.saving = true;
  renderWorkspaceModal();
  try {
    const res = await api(`/api/workspaces/${encodeURIComponent(wm.workspaceId)}`, { method: "DELETE" });
    const deletedId = wm.workspaceId;
    for (const c of state.chats) {
      if (c.workspaceId === deletedId) c.workspaceId = "";
    }
    delete state.collapsedWorkspaces[deletedId];
    persistCollapsedWorkspaces();
    const nextList = Array.isArray(res?.workspaces)
      ? res.workspaces
      : state.workspaces.filter((w) => w.id !== deletedId);
    applyWorkspacesFromServer(nextList);
    closeModal("workspaceModal");
    showToast(`已删除工作区「${label}」`);
  } catch (err) {
    showToast(`删除工作区失败: ${err.message}`, true);
  } finally {
    wm.saving = false;
    renderWorkspaceModal();
  }
}

async function pickAndAppendFoldersToWorkspace(workspaceId) {
  const ws = getWorkspaceById(workspaceId);
  if (!ws) return;
  try {
    const picked = await api("/api/workspaces/pick-folder", { method: "POST", body: "{}" });
    if (picked?.canceled) return;
    const paths = Array.isArray(picked?.paths) ? picked.paths : picked?.path ? [picked.path] : [];
    if (!paths.length) return;
    const res = await api(`/api/workspaces/${encodeURIComponent(ws.id)}/folders`, {
      method: "POST",
      body: JSON.stringify({ paths }),
    });
    if (Array.isArray(res?.workspaces)) {
      applyWorkspacesFromServer(res.workspaces);
    } else if (res?.workspace) {
      const idx = state.workspaces.findIndex((w) => w.id === res.workspace.id);
      if (idx >= 0) state.workspaces[idx] = res.workspace;
      applyWorkspacesFromServer(state.workspaces);
    }
    showToast(`已向「${ws.name}」添加 ${paths.length} 个文件夹`);
  } catch (err) {
    showToast(`添加文件夹失败: ${err.message}`, true);
  }
}

function openMoveChatWorkspaceModal(chatId) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return;
  state.moveChatWsModalChatId = chat.id;

  const captionEl = document.getElementById("moveChatWsCaption");
  if (captionEl) captionEl.textContent = `对话：${chat.title || chat.id}`;

  const listEl = document.getElementById("moveChatWsList");
  if (listEl) {
    const resolved = resolveChatWorkspaceMeta(chat);
    const currentWsId = resolved.workspace?.id || "";
    const wsRows = (state.workspaces || [])
      .map((ws) => {
        const isActive = currentWsId === ws.id;
        const entries = getWorkspaceFolderEntries(ws);
        const desc = entries.length
          ? `${entries.length} 个目录 · ${entries.map((e) => e.name).slice(0, 3).join("、")}${entries.length > 3 ? "…" : ""}`
          : "未配置目录";
        return `
        <button type="button" class="move-ws-item ${isActive ? "active" : ""}" data-pick-move-ws="${esc(ws.id)}" role="option" aria-selected="${isActive}" title="${esc(formatWorkspaceFoldersTooltip(ws))}">
          <span class="ws-folder-icon" style="--ws-color:${esc(ws.color || "var(--sidebar-muted)")}">${SVG.folder}</span>
          <div class="move-ws-item-main">
            <div class="move-ws-item-top">
              <span class="move-ws-item-name">${esc(ws.name)}</span>
              ${isActive && resolved.matchedBy === "cwd" ? '<span class="ws-folder-tag">按目录匹配</span>' : ""}
            </div>
            <div class="move-ws-item-desc">${esc(desc)}</div>
          </div>
          ${isActive ? `<span class="t3-pop-check">${SVG.check}</span>` : ""}
        </button>`;
      })
      .join("");

    const isUngrouped =
      !currentWsId ||
      chat.workspaceId === WORKSPACE_NONE ||
      (chat.workspaceId === "" && resolved.matchedBy === "none");
    const ungroupedRow = `
      <button type="button" class="move-ws-item ${isUngrouped ? "active" : ""}" data-pick-move-ws="${WORKSPACE_NONE}" role="option" aria-selected="${isUngrouped}">
        <span class="ws-folder-icon" style="--ws-color:var(--sidebar-muted)">${SVG.chat}</span>
        <div class="move-ws-item-main">
          <div class="move-ws-item-top">
            <span class="move-ws-item-name">移出到未分组</span>
          </div>
          <div class="move-ws-item-desc">不归属指定工作区（通用对话）</div>
        </div>
        ${isUngrouped ? `<span class="t3-pop-check">${SVG.check}</span>` : ""}
      </button>`;

    listEl.innerHTML = wsRows
      ? `${wsRows}<div class="tb-more-divider" role="separator"></div>${ungroupedRow}`
      : `<div class="ws-folder-empty">尚未创建任何工作区，点击下方「+ 新建工作区」即可分组</div>`;
  }

  openModal("moveChatWorkspaceModal");
}

async function moveChatToWorkspace(chatId, targetWorkspaceId) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return;
  const rawTarget = String(targetWorkspaceId || "").trim();
  const cleanId = !rawTarget || rawTarget === WORKSPACE_NONE ? WORKSPACE_NONE : rawTarget;
  try {
    const res = await api(`/api/chats/${encodeURIComponent(chat.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ workspaceId: cleanId }),
    });
    if (res?.chat) {
      upsertChatInState(res.chat);
    } else {
      chat.workspaceId = cleanId;
      renderSidebar();
      renderWorkspace();
    }
    if (cleanId && cleanId !== WORKSPACE_NONE) uncollapseWorkspace(cleanId);
    else uncollapseWorkspace("__ungrouped__");
    renderSidebar();
    closeModal("moveChatWorkspaceModal");
    const targetWs = cleanId !== WORKSPACE_NONE ? getWorkspaceById(cleanId) : null;
    showToast(targetWs ? `已移入工作区「${targetWs.name}」` : "已移出到未分组");
  } catch (err) {
    showToast(`移动工作区失败: ${err.message}`, true);
  }
}

// ==================== Checkpoint Recovery Helpers ====================

const RECOVERY_REASON_LABELS = {
  auto_resume_disabled: "已关闭启动自动恢复",
  max_attempts_reached: "已达到最大自动恢复次数",
  max_attempts_exceeded: "已达到最大自动恢复次数",
  checkpoint_expired: "断点已超过自动恢复时效",
  expired: "断点已超过自动恢复时效",
  stale: "断点已超时过期",
  archived: "对话已归档",
  app_restart: "应用重启中断",
  process_restart: "进程重启中断",
  server_restart: "服务重启中断",
  manual_pause: "已暂停自动恢复",
  resume_failed: "自动恢复执行异常",
};

function formatRecoveryReason(reason) {
  const r = String(reason || "").trim();
  if (!r) return "";
  return RECOVERY_REASON_LABELS[r] || r;
}

function normalizeChatRecovery(chat) {
  const raw = chat?.recovery;
  if (!raw || typeof raw !== "object") return null;
  const status = String(raw.status || "").trim();
  if (!["pending", "resuming", "paused", "failed"].includes(status)) return null;
  if (raw.hasCheckpoint === false) return null;
  const members = Array.isArray(raw.members)
    ? raw.members
        .filter((m) => m && typeof m === "object")
        .map((m) => ({
          memberId: String(m.memberId || "").trim(),
          memberLabel: String(m.memberLabel || m.label || m.memberId || "成员").trim(),
          role: String(m.role || "").trim(),
          hasConversationId: Boolean(m.hasConversationId),
          lastActivity: String(m.lastActivity || "").trim(),
          taskSnippet: String(m.taskSnippet || "").trim(),
          queuedCount: Math.max(0, Number(m.queuedCount) || 0),
          resumeAttempts: Math.max(0, Number(m.resumeAttempts) || 0),
          interruptedAt: Number(m.interruptedAt) || 0,
        }))
    : [];
  const memberQueuedSum = members.reduce((sum, m) => sum + (m.queuedCount || 0), 0);
  const totalQueued = Math.max(Math.max(0, Number(raw.totalQueued) || 0), memberQueuedSum);
  return {
    status,
    hasCheckpoint: raw.hasCheckpoint !== false,
    reason: String(raw.reason || "").trim(),
    pauseReason: String(raw.pauseReason || "").trim(),
    interruptedAt: Number(raw.interruptedAt) || 0,
    updatedAt: Number(raw.updatedAt) || 0,
    resumedAt: Number(raw.resumedAt) || 0,
    attempts: Math.max(0, Number(raw.attempts) || 0),
    maxAttempts: Math.max(1, Number(raw.maxAttempts) || 2),
    autoResumeEnabled: raw.autoResumeEnabled !== false,
    totalQueued,
    members,
  };
}

function computeChatRecoverySig(chat) {
  const rec = normalizeChatRecovery(chat);
  const inFlight = chat?.id ? state.chatRecoveryActionInFlight.get(chat.id) || "" : "";
  if (!rec) return inFlight ? `none:${inFlight}` : "";
  const mSig = rec.members
    .map(
      (m) =>
        `${m.memberId}:${m.memberLabel}:${m.role}:${m.hasConversationId ? 1 : 0}:${m.lastActivity}:${m.taskSnippet}:${m.queuedCount}:${m.resumeAttempts}:${m.interruptedAt}`,
    )
    .join(";");
  return `${rec.status}|${rec.hasCheckpoint ? 1 : 0}|${rec.reason}|${rec.pauseReason}|${rec.interruptedAt}|${rec.updatedAt}|${rec.resumedAt}|${rec.attempts}/${rec.maxAttempts}|${rec.autoResumeEnabled ? 1 : 0}|${rec.totalQueued}|${mSig}|${inFlight}`;
}

function formatRecoveryMembersSummary(rec, chat, { maxShown = 3 } = {}) {
  let labels = (rec?.members || []).map((m) => m.memberLabel).filter(Boolean);
  if (!labels.length && Array.isArray(chat?.members)) {
    labels = chat.members.filter((m) => m && m.status === "interrupted").map((m) => m.label).filter(Boolean);
  }
  if (!labels.length) return { summary: "相关角色", fullList: "" };
  const shown = labels.slice(0, maxShown);
  const summary = labels.length > maxShown ? `${shown.join("、")} 等 ${labels.length} 位角色` : shown.join("、");
  return { summary, fullList: labels.join("、") };
}

function formatRecoveryStepSummary(rec) {
  const members = rec?.members || [];
  if (!members.length) return "";
  const entries = [];
  for (const m of members) {
    const snippet = m.lastActivity || m.taskSnippet || "";
    if (!snippet) continue;
    entries.push(members.length > 1 ? `${m.memberLabel}: ${snippet}` : snippet);
    if (entries.length >= 2) break;
  }
  return entries.join(" · ");
}

function formatRecoveryMembersTooltip(rec) {
  const members = rec?.members || [];
  if (!members.length) return "";
  return members
    .map((m) => {
      const parts = [m.memberLabel];
      if (m.lastActivity || m.taskSnippet) parts.push(m.lastActivity || m.taskSnippet);
      if (m.queuedCount > 0) parts.push(`排队 ${m.queuedCount} 条`);
      if (m.resumeAttempts > 0) parts.push(`已重试 ${m.resumeAttempts} 次`);
      return parts.join(" · ");
    })
    .join("\n");
}

function renderChatRecoveryBannerHtml(chat) {
  const rec = normalizeChatRecovery(chat);
  if (!rec) return "";

  const inFlight = state.chatRecoveryActionInFlight.get(chat.id) || "";
  const isActionBusy = Boolean(inFlight);
  const isResumingReq = inFlight === "resuming";
  const isDiscardingReq = inFlight === "discarding";
  const { summary: memberSummary, fullList: memberFullList } = formatRecoveryMembersSummary(rec, chat);
  const stepSummary = formatRecoveryStepSummary(rec);
  const membersTooltip = formatRecoveryMembersTooltip(rec) || memberFullList;
  const maxAttempts = Math.max(1, rec.maxAttempts || 2);

  if (rec.status === "resuming") {
    const attemptNum = Math.max(1, rec.attempts || 1);
    const displayMax = Math.max(attemptNum, maxAttempts);
    const metaParts = [];
    if (stepSummary) {
      metaParts.push(`<span class="gc-recovery-meta-item gc-recovery-step" title="${esc(stepSummary)}">中断前进度：${esc(stepSummary)}</span>`);
    }
    if (rec.totalQueued > 0) {
      metaParts.push(`<span class="gc-recovery-meta-item">待续排队 ${rec.totalQueued} 条</span>`);
    }
    if (rec.interruptedAt > 0) {
      metaParts.push(
        `<span class="gc-recovery-meta-item" title="${esc(fmtDateTime(rec.interruptedAt))}">中断于 ${esc(fmtTimeShort(rec.interruptedAt))}</span>`,
      );
    }
    return `
      <div class="gc-recovery-banner is-resuming" data-recovery-banner data-recovery-status="resuming" role="status" aria-live="polite">
        <div class="gc-recovery-main">
          <span class="gc-recovery-indicator is-resuming" aria-hidden="true">
            <span class="status-dot is-running"></span>
          </span>
          <div class="gc-recovery-copy">
            <div class="gc-recovery-title-row">
              <span class="gc-recovery-title" title="${esc(membersTooltip)}">应用重启后已自动从断点恢复（${esc(memberSummary)} · 第 ${attemptNum}/${displayMax} 次）</span>
            </div>
            ${metaParts.length ? `<div class="gc-recovery-meta">${metaParts.join('<span class="gc-recovery-sep" aria-hidden="true">·</span>')}</div>` : ""}
          </div>
        </div>
        <div class="gc-recovery-actions">
          <button type="button" class="gc-recovery-btn is-secondary" data-recovery-discard ${isActionBusy ? "disabled" : ""} title="取消并丢弃当前断点记录">
            ${isDiscardingReq ? '<span class="shimmer-text">丢弃中...</span>' : "丢弃断点"}
          </button>
        </div>
      </div>`;
  }

  const titleByStatus = {
    pending: "检测到未完成断点，待继续恢复",
    paused: "自动断点恢复已暂停，等待手动继续",
    failed: "自动断点恢复未完成，可手动继续重试",
  };
  const titleText = titleByStatus[rec.status] || titleByStatus.pending;
  const pauseReasonText = formatRecoveryReason(rec.pauseReason);
  const reasonTextStr = !pauseReasonText ? formatRecoveryReason(rec.reason) : "";

  const metaParts = [];
  if (rec.interruptedAt > 0) {
    metaParts.push(
      `<span class="gc-recovery-meta-item" title="${esc(fmtDateTime(rec.interruptedAt))}">中断于 ${esc(fmtTimeShort(rec.interruptedAt))} (${esc(fmtShortAgo(rec.interruptedAt))})</span>`,
    );
  }
  metaParts.push(
    `<span class="gc-recovery-meta-item" title="${esc(membersTooltip)}">受影响角色：<strong>${esc(memberSummary)}</strong></span>`,
  );
  if (rec.totalQueued > 0) {
    metaParts.push(`<span class="gc-recovery-meta-item">待执行排队 ${rec.totalQueued} 条</span>`);
  }
  if (stepSummary) {
    metaParts.push(`<span class="gc-recovery-meta-item gc-recovery-step" title="${esc(stepSummary)}">最近进度：${esc(stepSummary)}</span>`);
  }
  if (reasonTextStr) {
    metaParts.push(`<span class="gc-recovery-meta-item" title="${esc(reasonTextStr)}">${esc(reasonTextStr)}</span>`);
  }

  return `
    <div class="gc-recovery-banner is-amber is-${esc(rec.status)}" data-recovery-banner data-recovery-status="${esc(rec.status)}" role="alert">
      <div class="gc-recovery-main">
        <span class="gc-recovery-indicator is-amber" aria-hidden="true">${SVG.alertTriangle}</span>
        <div class="gc-recovery-copy">
          <div class="gc-recovery-title-row">
            <span class="gc-recovery-title">${esc(titleText)}</span>
            ${rec.attempts > 0 ? `<span class="gc-recovery-pill is-amber">已尝试 ${rec.attempts}/${Math.max(rec.attempts, maxAttempts)} 次</span>` : ""}
            ${pauseReasonText ? `<span class="gc-recovery-pill is-reason" title="${esc(pauseReasonText)}">${esc(pauseReasonText)}</span>` : ""}
          </div>
          ${metaParts.length ? `<div class="gc-recovery-meta">${metaParts.join('<span class="gc-recovery-sep" aria-hidden="true">·</span>')}</div>` : ""}
        </div>
      </div>
      <div class="gc-recovery-actions">
        <button type="button" class="gc-recovery-btn is-primary" data-recovery-resume ${isActionBusy ? "disabled" : ""} title="从断点继续恢复受影响角色执行">
          ${isResumingReq ? '<span class="shimmer-text">恢复中...</span>' : `${SVG.play}<span>继续恢复</span>`}
        </button>
        <button type="button" class="gc-recovery-btn is-secondary" data-recovery-discard ${isActionBusy ? "disabled" : ""} title="清除未完成的断点记录">
          ${isDiscardingReq ? '<span class="shimmer-text">丢弃中...</span>' : "丢弃断点"}
        </button>
      </div>
    </div>`;
}

async function resumeChatRecovery(chatId) {
  if (!chatId || state.chatRecoveryActionInFlight.has(chatId)) return;
  state.chatRecoveryActionInFlight.set(chatId, "resuming");
  renderWorkspace();
  try {
    const res = await api(`/api/chats/${encodeURIComponent(chatId)}/recovery/resume`, {
      method: "POST",
      body: "{}",
    });
    state.chatRecoveryActionInFlight.delete(chatId);
    if (res?.chat) {
      upsertChatInState(res.chat);
    } else {
      renderWorkspace();
    }
    const resumedCount = Number(res?.resumedCount) || 0;
    showToast(resumedCount > 0 ? `已从断点继续恢复 ${resumedCount} 位角色` : "已发起断点恢复");
  } catch (err) {
    state.chatRecoveryActionInFlight.delete(chatId);
    renderWorkspace();
    showToast(`断点恢复失败: ${err.message}`, true);
  }
}

async function discardChatRecovery(chatId) {
  if (!chatId || state.chatRecoveryActionInFlight.has(chatId)) return;
  state.chatRecoveryActionInFlight.set(chatId, "discarding");
  renderWorkspace();
  try {
    const res = await api(`/api/chats/${encodeURIComponent(chatId)}/recovery/discard`, {
      method: "POST",
      body: "{}",
    });
    state.chatRecoveryActionInFlight.delete(chatId);
    if (res?.chat) {
      upsertChatInState(res.chat);
    } else {
      renderWorkspace();
    }
    showToast("已丢弃断点记录");
  } catch (err) {
    state.chatRecoveryActionInFlight.delete(chatId);
    renderWorkspace();
    showToast(`丢弃断点失败: ${err.message}`, true);
  }
}

function bindChatRecoveryBanner(container, chat) {
  if (!container || !chat) return;
  container.querySelector("[data-recovery-resume]")?.addEventListener("click", () => {
    void resumeChatRecovery(chat.id);
  });
  container.querySelector("[data-recovery-discard]")?.addEventListener("click", () => {
    void discardChatRecovery(chat.id);
  });
}

// ==================== Shared Collaboration & Auto-Reply Chat Actions ====================

function compareCollabChatsDesc(a, b) {
  if (typeof window !== "undefined" && typeof window.WorkbenchSidebarContextMenu?.compareCollabChatsDesc === "function") {
    return window.WorkbenchSidebarContextMenu.compareCollabChatsDesc(a, b);
  }
  const aPinned = Boolean(a?.pinned);
  const bPinned = Boolean(b?.pinned);
  if (aPinned !== bPinned) return aPinned ? -1 : 1;
  if (aPinned && bPinned) {
    const aPinRaw = Number(a?.pinnedAt || 0);
    const bPinRaw = Number(b?.pinnedAt || 0);
    const aPinTs = (Number.isFinite(aPinRaw) && aPinRaw > 0 ? aPinRaw : 0) || (Number(a?.updatedAt) || 0);
    const bPinTs = (Number.isFinite(bPinRaw) && bPinRaw > 0 ? bPinRaw : 0) || (Number(b?.updatedAt) || 0);
    if (bPinTs !== aPinTs) return bPinTs - aPinTs;
  }
  return (
    (Number(b?.updatedAt) || 0) - (Number(a?.updatedAt) || 0) ||
    (Number(b?.createdAt) || 0) - (Number(a?.createdAt) || 0) ||
    String(a?.id || "").localeCompare(String(b?.id || ""))
  );
}

async function copySidebarTextWithToast(text, label) {
  const val = String(text || "").trim();
  if (!val) {
    showToast(`没有可复制的${label}`, true);
    return false;
  }
  const ok = await copyTextWithFallback(val);
  showToast(ok ? `已复制${label}` : `复制${label}失败`, !ok);
  return ok;
}

async function renameCollabChat(chatId, nextTitle) {
  const chat = state.chats.find((c) => c.id === chatId);
  const trimmed = String(nextTitle || "").trim();
  if (!chat || !trimmed || trimmed === String(chat.title || "").trim()) return false;
  try {
    const res = await api(`/api/chats/${encodeURIComponent(chat.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ title: trimmed }),
    });
    if (res?.chat) upsertChatInState(res.chat);
    showToast("已重命名协作对话");
    return true;
  } catch (err) {
    showToast(err.message || "重命名失败", true);
    return false;
  }
}

async function promptRenameCollabChat(chatId) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return false;
  const next = prompt("修改协作对话标题：", chat.title);
  if (!next || !next.trim() || next.trim() === String(chat.title || "").trim()) return false;
  return await renameCollabChat(chatId, next.trim());
}

async function togglePinCollabChat(chatId) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return false;
  const nextPinned = !Boolean(chat.pinned);
  if (nextPinned && chat.status === "archived") {
    showToast("已归档对话暂不支持置顶，请先恢复对话", true);
    return false;
  }
  try {
    const res = await api(`/api/chats/${encodeURIComponent(chat.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ pinned: nextPinned }),
    });
    if (res?.chat) {
      upsertChatInState(res.chat);
    } else {
      chat.pinned = nextPinned;
      chat.pinnedAt = nextPinned ? Date.now() : 0;
      state.chats.sort(compareCollabChatsDesc);
      renderSidebar();
      renderWorkspace();
    }
    showToast(nextPinned ? "已置顶对话" : "已取消置顶");
    return true;
  } catch (err) {
    showToast(err.message || "置顶操作失败", true);
    return false;
  }
}

async function toggleArchiveCollabChat(chatId, forcedStatus = null) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return false;
  const nextStatus = forcedStatus || (chat.status === "archived" ? "active" : "archived");
  try {
    const res = await api(`/api/chats/${encodeURIComponent(chat.id)}`, {
      method: "PATCH",
      body: JSON.stringify({ status: nextStatus }),
    });
    if (res?.chat) upsertChatInState(res.chat);
    showToast(nextStatus === "archived" ? "已归档协作对话并释放进程" : "已恢复协作对话");
    return true;
  } catch (err) {
    showToast(err.message || "更新对话状态失败", true);
    return false;
  }
}

async function markCollabChatRead(chatId, { silent = false } = {}) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return false;
  if (!(Number(chat.unreadCount) > 0)) return true;
  const prevUnread = chat.unreadCount;
  chat.unreadCount = 0;
  renderSidebar();
  try {
    await api(`/api/chats/${encodeURIComponent(chat.id)}/read`, { method: "POST" });
    if (!silent) showToast("已标记为已读");
    return true;
  } catch (err) {
    chat.unreadCount = prevUnread;
    renderSidebar();
    if (!silent) showToast(err.message || "标记已读失败", true);
    return false;
  }
}

function removeChatFromLocalState(chatId) {
  if (!chatId) return;
  cleanupRemovedChatState(chatId);
  state.chats = state.chats.filter((x) => x.id !== chatId);
  if (state.activeView?.kind === "chat" && state.activeView.id === chatId) {
    state.activeView = pickDefaultPrimaryView();
  }
  if (state.secondaryView?.kind === "chat" && state.secondaryView.id === chatId) {
    state.secondaryView = null;
    state.splitView = false;
  }
  renderSidebar();
  renderWorkspace({ force: true });
}

async function deleteCollabChat(chatId) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return false;
  if (!confirm(`确定删除协作对话「${chat.title}」吗？（托管 worktree 将同步清理）`)) return false;
  try {
    await api(`/api/chats/${encodeURIComponent(chat.id)}`, { method: "DELETE" });
    removeChatFromLocalState(chat.id);
    showToast("已删除协作对话");
    return true;
  } catch (err) {
    showToast(err.message || "删除对话失败", true);
    return false;
  }
}

async function clearAutoReplyCooldown(sessionId) {
  if (!sessionId) return false;
  try {
    await api(`/api/threads/${encodeURIComponent(sessionId)}/clear-cooldown`, { method: "POST" });
    await loadAutoReplyChats();
    showToast("已解除本人发言冷却");
    return true;
  } catch (err) {
    showToast(err.message || "解除冷却失败", true);
    return false;
  }
}

async function escalateAutoReplySession(session) {
  if (!session?.sessionId) return false;
  try {
    const res = await api(`/api/autoreply-chats/${encodeURIComponent(session.sessionId)}/escalate`, {
      method: "POST",
      body: JSON.stringify({
        sessionTitle: session.sessionTitle,
        chatType: session.chatType,
        autoReplyOnComplete: false,
      }),
    });
    if (res?.chat) {
      upsertChatInState(res.chat);
      navigateTo({ kind: "chat", id: res.chat.id }, { force: true });
      showToast("已基于该外部通道会话创建协作对话");
      return true;
    }
    return false;
  } catch (err) {
    showToast(`创建失败: ${err.message}`, true);
    return false;
  }
}

function cancelSidebarInlineRename({ rerender = true, restoreFocus = false } = {}) {
  const active = state.inlineRename;
  if (!active) return false;
  active.settled = true;
  state.inlineRename = null;
  if (typeof active.cleanup === "function") {
    try {
      active.cleanup();
    } catch {}
  }
  if (rerender) {
    _lastCollabSidebarStructSig = "";
    renderSidebar();
    if (restoreFocus && active.chatId) {
      const row = document.querySelector(
        `#sidebarListCollab .thread-row[data-nav-kind="chat"][data-nav-id="${CSS.escape(active.chatId)}"]`,
      );
      try {
        row?.focus?.({ preventScroll: true });
      } catch {}
    }
  }
  return true;
}

function startSidebarInlineRename(chatId) {
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return;

  if (state.inlineRename) {
    cancelSidebarInlineRename({ rerender: true });
  }

  const rowBtn = document.querySelector(
    `#sidebarListCollab .thread-row[data-nav-kind="chat"][data-nav-id="${CSS.escape(chatId)}"]`,
  );
  const titleEl = rowBtn?.querySelector(".thread-row-title");
  if (!rowBtn || !titleEl || !rowBtn.parentNode) {
    void promptRenameCollabChat(chatId);
    return;
  }

  const originalTitle = String(chat.title || "");
  const itemEl = rowBtn.closest(".thread-item");

  // Swap <button class="thread-row"> with <div class="thread-row is-renaming"> during inline edit
  // to avoid invalid <input>-inside-<button> focus/click quirks in Safari/WKWebView.
  const editRow = document.createElement("div");
  editRow.className = `${rowBtn.className} is-renaming`;
  editRow.setAttribute("data-nav-kind", "chat");
  editRow.setAttribute("data-nav-id", chatId);
  while (rowBtn.firstChild) {
    editRow.appendChild(rowBtn.firstChild);
  }
  rowBtn.parentNode.replaceChild(editRow, rowBtn);
  itemEl?.classList.add("is-renaming");

  const input = document.createElement("input");
  input.type = "text";
  input.className = "thread-row-rename-input";
  input.value = originalTitle;
  input.setAttribute("aria-label", "重命名对话标题");
  input.setAttribute("autocomplete", "off");
  input.setAttribute("spellcheck", "false");
  titleEl.replaceWith(input);

  const session = {
    chatId,
    originalTitle,
    inputEl: input,
    settled: false,
    composing: false,
    cleanup: null,
  };
  state.inlineRename = session;

  const restoreRowInPlace = () => {
    try {
      if (input.parentNode) {
        input.replaceWith(titleEl);
      }
      while (editRow.firstChild) {
        rowBtn.appendChild(editRow.firstChild);
      }
      if (editRow.parentNode) {
        editRow.parentNode.replaceChild(rowBtn, editRow);
      }
      itemEl?.classList.remove("is-renaming");
    } catch {}
  };

  const finishAndRestore = ({ restoreFocus = false, deferRerender = false } = {}) => {
    if (typeof session.cleanup === "function") {
      try {
        session.cleanup();
      } catch {}
    }
    if (state.inlineRename === session) {
      state.inlineRename = null;
    }
    restoreRowInPlace();
    if (deferRerender) {
      // Avoid tearing down sibling DOM nodes mid-mousedown/click when blurring onto another sidebar row
      setTimeout(() => {
        if (!state.inlineRename) renderSidebar();
      }, 180);
      return;
    }
    _lastCollabSidebarStructSig = "";
    renderSidebar();
    if (restoreFocus) {
      const nextRow = document.querySelector(
        `#sidebarListCollab .thread-row[data-nav-kind="chat"][data-nav-id="${CSS.escape(chatId)}"]`,
      );
      try {
        nextRow?.focus?.({ preventScroll: true });
      } catch {}
    }
  };

  const commit = async ({ restoreFocus = false, deferRerenderOnNoop = false } = {}) => {
    if (session.settled) return;
    session.settled = true;
    const nextTitle = input.value.trim();
    if (!nextTitle || nextTitle === originalTitle.trim()) {
      finishAndRestore({ restoreFocus, deferRerender: deferRerenderOnNoop });
      return;
    }
    input.disabled = true;
    try {
      await renameCollabChat(chatId, nextTitle);
    } finally {
      finishAndRestore({ restoreFocus, deferRerender: false });
    }
  };

  const cancel = ({ restoreFocus = true } = {}) => {
    if (session.settled) return;
    session.settled = true;
    finishAndRestore({ restoreFocus, deferRerender: false });
  };

  const onCompositionStart = () => {
    session.composing = true;
  };
  const onCompositionEnd = () => {
    session.composing = false;
  };
  const onKeydown = (ev) => {
    if (ev.key === "Enter") {
      if (session.composing || ev.isComposing || ev.keyCode === 229) return;
      ev.preventDefault();
      ev.stopPropagation();
      void commit({ restoreFocus: true, deferRerenderOnNoop: false });
      return;
    }
    if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation();
      cancel({ restoreFocus: true });
    }
  };
  const onBlur = () => {
    if (session.settled) return;
    void commit({ restoreFocus: false, deferRerenderOnNoop: true });
  };
  const onClick = (ev) => {
    ev.stopPropagation();
  };

  input.addEventListener("compositionstart", onCompositionStart);
  input.addEventListener("compositionend", onCompositionEnd);
  input.addEventListener("keydown", onKeydown);
  input.addEventListener("blur", onBlur);
  input.addEventListener("click", onClick);

  session.cleanup = () => {
    input.removeEventListener("compositionstart", onCompositionStart);
    input.removeEventListener("compositionend", onCompositionEnd);
    input.removeEventListener("keydown", onKeydown);
    input.removeEventListener("blur", onBlur);
    input.removeEventListener("click", onClick);
  };

  try {
    input.focus();
    input.select();
  } catch {}
}

// ==================== Sidebar: Workspace-Grouped Collaboration Chats + Auto-Reply ====================

function getChatPendingQuestionCount(chat) {
  if (!chat || chat.status === "archived") return 0;
  if (typeof window !== "undefined" && typeof window.WorkbenchAskUserQuestion?.getPendingCount === "function") {
    return window.WorkbenchAskUserQuestion.getPendingCount(chat);
  }
  if (Array.isArray(chat.pendingQuestions)) {
    return chat.pendingQuestions.filter((q) => q && (!q.status || q.status === "pending")).length;
  }
  const n = Number(chat.pendingQuestionCount || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function computeCollabRowPreviewText(c) {
  const busy = Boolean(c.busy);
  const rec = normalizeChatRecovery(c);
  const isRecovering = rec?.status === "resuming";
  const isPendingRecovery = Boolean(rec && rec.status !== "resuming");
  const busyMembers = (c.members || []).filter((m) => m.runtime?.busy);
  const recNames = (rec?.members || []).map((m) => m.memberLabel).filter(Boolean).slice(0, 2).join("、");
  const recStep = (rec?.members || []).map((m) => m.lastActivity || m.taskSnippet).find(Boolean) || "";
  if (isRecovering) {
    if (busy && busyMembers.length > 0) {
      return `断点恢复中 · ${busyMembers.map((m) => m.label).slice(0, 2).join("、")}：${busyMembers[0]?.runtime?.lastActivity || recStep || "恢复执行中..."}`;
    }
    return `断点恢复中 · ${recNames ? `${recNames}${recStep ? ` · ${recStep}` : ""}` : recStep || "正在恢复上下文..."}`;
  }
  if (busy) {
    if (busyMembers.length > 2) {
      return `${busyMembers.map((m) => m.label).slice(0, 2).join("、")} 等 ${busyMembers.length} 人并行中`;
    }
    if (busyMembers.length > 1) {
      const act = busyMembers[0]?.runtime?.lastActivity || "并行处理中...";
      return `${busyMembers.map((m) => m.label).join("、")} · ${act}`;
    }
    const activeLabel = busyMembers[0]?.label || "";
    const act = busyMembers[0]?.runtime?.lastActivity || "处理中...";
    return activeLabel ? `${activeLabel}：${act}` : act;
  }
  if (isPendingRecovery) {
    return `待恢复 · ${recNames || "未完成断点"}${rec?.pauseReason ? ` · ${formatRecoveryReason(rec.pauseReason)}` : recStep ? ` · ${recStep}` : ""}`;
  }
  return "";
}

function renderCollabChatRowHtml(c, { showMoveAction = false } = {}) {
  const isActive =
    (state.activeView?.kind === "chat" && state.activeView.id === c.id) ||
    (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === c.id);
  const busy = Boolean(c.busy);
  const rec = normalizeChatRecovery(c);
  const isRecovering = rec?.status === "resuming";
  const isPendingRecovery = Boolean(rec && rec.status !== "resuming");
  const pendingQCount = getChatPendingQuestionCount(c);
  const mrMembers = (c.members || []).filter((m) => m.role === "mr_review" && (m.mr || m.peerMr));
  const linkedSession = getLinkedSession(c);

  const tooltipParts = [c.title || ""];
  if (mrMembers.length) {
    const mrIds = mrMembers
      .map((m) => (m.mr || m.peerMr)?.mrId)
      .filter(Boolean)
      .map((id) => `!${id}`);
    if (mrIds.length) tooltipParts.push(`MR ${mrIds.join(" / ")}`);
  }
  if (linkedSession?.sessionId) {
    tooltipParts.push("已关联外部通道");
  }
  if (c.status === "archived") {
    tooltipParts.push("已归档");
  }
  if (!busy && !isRecovering && !isPendingRecovery && c.lastMessagePreview?.text) {
    const snippet = `${c.lastMessagePreview.author ? `${c.lastMessagePreview.author}: ` : ""}${c.lastMessagePreview.text}`;
    tooltipParts.push(snippet.length > 90 ? `${snippet.slice(0, 90)}…` : snippet);
  }
  const rowTooltip = tooltipParts.filter(Boolean).join("\n");

  const unreadBadge =
    !isActive && c.unreadCount > 0 ? `<span class="count-pill accent">${c.unreadCount}</span>` : "";
  const rightMetaHtml = unreadBadge
    ? unreadBadge
    : c.status === "archived"
      ? `<span class="thread-row-time">已归档</span>`
      : `<span class="thread-row-time">${fmtShortAgo(c.updatedAt)}</span>`;

  const statusIndicatorHtml = renderStatusIndicator(busy || isRecovering, collabChatDotColor(c, { isActive }));
  const isPinned = Boolean(c.pinned);
  const pinBadgeHtml = isPinned
    ? `<span class="thread-pin-icon" title="已置顶" aria-label="已置顶">${SVG.pinSm}</span>`
    : "";

  const showSubRow = busy || pendingQCount > 0 || isRecovering || isPendingRecovery;
  const livePreview = showSubRow ? computeCollabRowPreviewText(c) : "";
  const pendingQInlineHtml =
    pendingQCount > 0
      ? `<span class="sidebar-role-pill ask-pending" title="${pendingQCount} 个问题等待你的确认">待确认${pendingQCount > 1 ? ` ${pendingQCount}` : ""}</span>`
      : "";
  const subRowHtml = showSubRow
    ? `<div class="thread-row-sub ${pendingQCount > 0 ? "is-attention" : "is-status"}">
        ${pendingQInlineHtml}
        ${livePreview ? `<span class="thread-row-preview">${esc(livePreview)}</span>` : ""}
      </div>`
    : "";

  return `
  <div class="thread-item ${isActive ? "active" : ""} ${isPinned ? "is-pinned" : ""} ${showMoveAction ? "has-ws-action" : ""} ${showSubRow ? "has-sub" : "is-compact"} ${isRecovering ? "is-recovering" : isPendingRecovery ? "is-recovery-pending" : ""} ${pendingQCount > 0 ? "has-pending-question" : ""}">
    <button type="button" class="thread-row ${isActive ? "active" : ""}" data-nav-kind="chat" data-nav-id="${esc(c.id)}" title="${esc(rowTooltip)}">
      <div class="thread-row-main">
        ${statusIndicatorHtml}
        ${pinBadgeHtml}
        <span class="thread-row-title">${esc(c.title)}</span>
        <span class="thread-row-right">
          ${rightMetaHtml}
        </span>
      </div>
      ${subRowHtml}
    </button>
    ${
      showMoveAction
        ? `<button type="button" class="thread-row-action" data-move-chat-ws="${esc(c.id)}" title="移动到工作区…" aria-label="移动到工作区">${SVG.folderMove}</button>`
        : ""
    }
  </div>`;
}

function collabChatDotColor(chat, { isActive = false } = {}) {
  if (!chat || chat.status === "archived") return "";
  const hasErr = (chat.members || []).some((m) => m.status === "error" || m.status === "failed");
  if (hasErr) return "red";
  if (getChatPendingQuestionCount(chat) > 0) return "amber";
  const rec = normalizeChatRecovery(chat);
  if (rec && rec.status !== "resuming") return "amber";
  const hasInterrupted = (chat.members || []).some((m) => !m.runtime?.busy && m.status === "interrupted");
  if (hasInterrupted) return "amber";
  const hasPausedMr = (chat.members || []).some(
    (m) => m.role === "mr_review" && m.engine === "mr_gateway" && m.status === "paused",
  );
  if (hasPausedMr) return "amber";
  return "";
}

let _lastCollabSidebarStructSig = "";
let _lastArSidebarSig = "";

function renderSidebar() {
  const newChatHomeBtn = document.getElementById("btnNewChatHome");
  if (newChatHomeBtn) {
    newChatHomeBtn.classList.toggle("active", state.activeView?.kind === "new");
  }
  const inboxViewBtn = document.getElementById("btnOpenInboxView");
  if (inboxViewBtn) {
    inboxViewBtn.classList.toggle("active", state.activeView?.kind === "inbox");
  }
  const automationsViewBtn = document.getElementById("btnOpenAutomationsView");
  if (automationsViewBtn) {
    automationsViewBtn.classList.toggle("active", state.activeView?.kind === "automations");
  }
  document.querySelectorAll("#pluginNavSlot [data-plugin-nav-id]").forEach((btn) => {
    const navId = btn.getAttribute("data-plugin-nav-id");
    btn.classList.toggle("active", state.activeView?.kind === "plugin" && state.activeView.id === navId);
  });

  document.querySelectorAll(".cat-group").forEach((sec) => {
    const cat = sec.getAttribute("data-cat");
    sec.classList.toggle("collapsed", Boolean(state.collapsedCategories[cat]));
  });

  // 1. Flat Collaboration Chats
  const activeCount = state.chats.filter((c) => c.status !== "archived").length;
  const archivedCount = state.chats.length - activeCount;
  const archBtn = document.getElementById("btnToggleArchivedChats");
  if (archBtn) {
    archBtn.classList.toggle("active", state.showArchivedChats);
    archBtn.textContent = state.showArchivedChats ? `全部(${state.chats.length})` : "活跃";
    archBtn.title = state.showArchivedChats
      ? "当前显示全部（含已归档），点击仅显示活跃"
      : `当前仅显示活跃对话（已隐藏 ${archivedCount} 个已归档），点击显示全部`;
  }
  document.getElementById("catCountCollab").textContent = String(state.showArchivedChats ? state.chats.length : activeCount);

  const collabFiltered = state.chats
    .filter((c) => {
      const isCurrent =
        (state.activeView?.kind === "chat" && state.activeView.id === c.id) ||
        (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === c.id);
      if (!state.showArchivedChats && c.status === "archived" && !isCurrent) return false;
      return true;
    })
    .sort(compareCollabChatsDesc);

  const collabListEl = document.getElementById("sidebarListCollab");
  const hasWorkspaces = Array.isArray(state.workspaces) && state.workspaces.length > 0;
  const isInlineRenamingCollab = Boolean(
    state.inlineRename?.chatId &&
      state.inlineRename?.inputEl &&
      collabListEl &&
      collabListEl.contains(state.inlineRename.inputEl),
  );

  const wsSig = hasWorkspaces
    ? state.workspaces
        .map(
          (ws) =>
            `${ws.id}:${ws.name}:${ws.color || ""}:${state.collapsedWorkspaces?.[ws.id] ? 1 : 0}:${(ws.folders || []).join(";")}`,
        )
        .join(",") + `|ug:${state.collapsedWorkspaces?.__ungrouped__ ? 1 : 0}`
    : "no-ws";
  const collabRowsSig = collabFiltered
    .map((c) => {
      const isActive =
        (state.activeView?.kind === "chat" && state.activeView.id === c.id) ||
        (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === c.id);
      const rec = normalizeChatRecovery(c);
      const busyLabels = (c.members || [])
        .filter((m) => m.runtime?.busy)
        .map((m) => m.label)
        .join(",");
      const mrSig = (c.members || [])
        .filter((m) => m.role === "mr_review" && (m.mr || m.peerMr))
        .map((m) => (m.mr || m.peerMr)?.mrId || "")
        .join(",");
      const previewStable = c.busy ? "busy" : `${c.lastMessagePreview?.author || ""}:${c.lastMessagePreview?.text || ""}`;
      const pendingQCount = getChatPendingQuestionCount(c);
      return `${c.id}|${c.title}|${c.status}|${c.pinned ? 1 : 0}|${Number(c.pinnedAt) || 0}|${c.workspaceId || ""}|${c.defaultCwd || ""}|${isActive ? 1 : 0}|${c.busy ? 1 : 0}|${isActive ? 0 : c.unreadCount || 0}|${pendingQCount}|${(c.members || []).length}|${collabChatDotColor(c, { isActive })}|${fmtShortAgo(c.updatedAt)}|${rec?.status || ""}|${rec?.pauseReason || ""}|${busyLabels}|${mrSig}|${getLinkedSession(c)?.sessionId || ""}|${previewStable}`;
    })
    .join(";");
  const collabStructSig = `${state.showArchivedChats ? 1 : 0}#${wsSig}#${collabRowsSig}`;

  if (isInlineRenamingCollab) {
    // Preserve active inline rename input across SSE/polling ticks without overwriting DOM
  } else if (collabStructSig === _lastCollabSidebarStructSig && collabListEl.firstElementChild) {
    // Patch live activity preview text in-place for busy / recovering chats without tearing down sidebar DOM
    for (let i = 0; i < collabFiltered.length; i++) {
      const c = collabFiltered[i];
      const rec = normalizeChatRecovery(c);
      if (!c.busy && rec?.status !== "resuming") continue;
      const btn = collabListEl.querySelector(`.thread-row[data-nav-kind="chat"][data-nav-id="${CSS.escape(c.id)}"]`);
      const previewEl = btn?.querySelector(".thread-row-preview");
      if (previewEl) {
        const nextPreview = computeCollabRowPreviewText(c);
        if (nextPreview && previewEl.textContent !== nextPreview) previewEl.textContent = nextPreview;
      }
    }
  } else {
    _lastCollabSidebarStructSig = collabStructSig;
    const patchedViaKeyed =
      typeof renderCollabSidebarWithKeyedPatch === "function" &&
      renderCollabSidebarWithKeyedPatch(collabListEl, collabFiltered, { hasWorkspaces });
    if (!patchedViaKeyed) {
      if (!hasWorkspaces) {
        if (!collabFiltered.length) {
          collabListEl.innerHTML = `<div class="cat-empty">点击上方「新建对话」开始</div>`;
        } else {
          collabListEl.innerHTML = collabFiltered
            .map((c) => renderCollabChatRowHtml(c, { showMoveAction: false }))
            .join("");
        }
      } else {
        const grouped = new Map();
        for (const ws of state.workspaces) grouped.set(ws.id, []);
        const ungrouped = [];
        for (const c of collabFiltered) {
          const ws = resolveChatWorkspace(c);
          if (ws && grouped.has(ws.id)) grouped.get(ws.id).push(c);
          else ungrouped.push(c);
        }

        const groupHtmls = state.workspaces.map((ws) => {
          const chats = grouped.get(ws.id) || [];
          const isCollapsed = Boolean(state.collapsedWorkspaces?.[ws.id]);
          const folderTip = formatWorkspaceFoldersTooltip(ws);
          const wsBusy = chats.some((c) => Boolean(c.busy));
          const wsPendingQ = chats.reduce((acc, c) => acc + getChatPendingQuestionCount(c), 0);
          const wsUnread = chats.reduce((acc, c) => {
            const isCurrent =
              (state.activeView?.kind === "chat" && state.activeView.id === c.id) ||
              (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === c.id);
            return acc + (!isCurrent && c.unreadCount > 0 ? Number(c.unreadCount) || 0 : 0);
          }, 0);
          const activeChatsInWs = chats.filter((c) => c.status !== "archived").length;
          const shownCount = state.showArchivedChats ? chats.length : activeChatsInWs;
          const collapsedHint = isCollapsed
            ? wsPendingQ > 0
              ? `<span class="ws-collapsed-pending" title="${wsPendingQ} 个问题待确认"><span class="status-dot amber"></span>${wsPendingQ}</span>`
              : wsUnread > 0
                ? `<span class="count-pill accent">${wsUnread}</span>`
                : wsBusy
                  ? `<span class="status-dot is-running"></span>`
                  : ""
            : "";

          return `
      <div class="ws-group ${isCollapsed ? "collapsed" : ""}" data-ws-id="${esc(ws.id)}">
        <div class="ws-header">
          <button type="button" class="ws-toggle" data-toggle-ws="${esc(ws.id)}" title="${esc(folderTip)}" aria-expanded="${!isCollapsed}">
            <span class="ws-chevron-wrap" aria-hidden="true">${SVG.wsChevron}</span>
            <span class="ws-name">${esc(ws.name)}</span>
            <span class="ws-meta-right">
              ${collapsedHint}
              ${shownCount > 0 ? `<span class="ws-count">${shownCount}</span>` : ""}
            </span>
          </button>
          <div class="ws-actions">
            <button type="button" class="ws-act-btn" data-ws-new-chat="${esc(ws.id)}" title="在「${esc(ws.name)}」下新建协作对话" aria-label="在工作区下新建协作对话">${SVG.plus}</button>
            <button type="button" class="ws-act-btn" data-ws-edit="${esc(ws.id)}" title="管理工作区与多文件夹" aria-label="管理工作区">${SVG.gearSm}</button>
          </div>
        </div>
        <div class="ws-list">
          ${
            chats.length
              ? chats.map((c) => renderCollabChatRowHtml(c, { showMoveAction: true })).join("")
              : `<div class="ws-empty"><span>暂无对话</span><button type="button" class="ws-empty-new-btn" data-ws-new-chat="${esc(ws.id)}">+ 新建</button></div>`
          }
        </div>
      </div>`;
        });

        if (ungrouped.length > 0) {
          const isUgCollapsed = Boolean(state.collapsedWorkspaces?.__ungrouped__);
          const ugUnread = ungrouped.reduce((acc, c) => {
            const isCurrent =
              (state.activeView?.kind === "chat" && state.activeView.id === c.id) ||
              (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === c.id);
            return acc + (!isCurrent && c.unreadCount > 0 ? Number(c.unreadCount) || 0 : 0);
          }, 0);
          const ugBusy = ungrouped.some((c) => Boolean(c.busy));
          const ugPendingQ = ungrouped.reduce((acc, c) => acc + getChatPendingQuestionCount(c), 0);
          const ugHint = isUgCollapsed
            ? ugPendingQ > 0
              ? `<span class="ws-collapsed-pending" title="${ugPendingQ} 个问题待确认"><span class="status-dot amber"></span>${ugPendingQ}</span>`
              : ugUnread > 0
                ? `<span class="count-pill accent">${ugUnread}</span>`
                : ugBusy
                  ? `<span class="status-dot is-running"></span>`
                  : ""
            : "";
          groupHtmls.push(`
      <div class="ws-group ws-ungrouped ${isUgCollapsed ? "collapsed" : ""}" data-ws-id="__ungrouped__">
        <div class="ws-header">
          <button type="button" class="ws-toggle" data-toggle-ws="__ungrouped__" aria-expanded="${!isUgCollapsed}">
            ${SVG.wsChevron}
            <span class="ws-name">未分组 / 通用对话</span>
            <span class="ws-meta-right">
              ${ugHint}
              <span class="ws-count">${ungrouped.length}</span>
            </span>
          </button>
        </div>
        <div class="ws-list">
          ${ungrouped.map((c) => renderCollabChatRowHtml(c, { showMoveAction: true })).join("")}
        </div>
      </div>`);
        }

        collabListEl.innerHTML = `<div class="ws-groups-wrap">${groupHtmls.join("")}</div>`;
      }
    }
  }

  // 2. Independent Auto-Reply Channel Sessions (with Noise Group Filtering)
  const allChats = getMergedAutoReplyChats();
  const nonNoiseChats = allChats.filter((c) => !c.isNoiseOnly);
  const noiseCount = allChats.length - nonNoiseChats.length;
  const chatFiltered = allChats.filter((c) => {
    const isCurrent =
      (state.activeView?.kind === "autoreply" && state.activeView.id === c.sessionId) ||
      (state.splitView && state.secondaryView?.kind === "autoreply" && state.secondaryView.id === c.sessionId);
    if (state.hideNoiseGroups && c.isNoiseOnly && !isCurrent) return false;
    return true;
  });

  const noiseBtn = document.getElementById("btnToggleNoiseGroups");
  if (noiseBtn) {
    noiseBtn.classList.toggle("active", state.hideNoiseGroups);
    noiseBtn.textContent = state.hideNoiseGroups ? "降噪" : "全部";
    noiseBtn.title = state.hideNoiseGroups
      ? `已隐藏 ${noiseCount} 个纯未@群/服务号会话，点击显示全部`
      : `当前显示全部 ${allChats.length} 个会话，点击隐藏噪音群`;
  }

  document.getElementById("catCountAutoreply").textContent =
    state.hideNoiseGroups && noiseCount > 0 ? `${nonNoiseChats.length}/${allChats.length}` : String(allChats.length);

  const arListEl = document.getElementById("sidebarListAutoreply");
  const arSig =
    `${state.hideNoiseGroups ? 1 : 0}|${noiseCount}|` +
    chatFiltered
      .map((c) => {
        const isActive =
          (state.activeView?.kind === "autoreply" && state.activeView.id === c.sessionId) ||
          (state.splitView && state.secondaryView?.kind === "autoreply" && state.secondaryView.id === c.sessionId);
        const channelMeta = getAutoReplyChannelMeta(c);
        return `${c.sessionId}|${c.sessionTitle || ""}|${isActive ? 1 : 0}|${c.processingCount || 0}|${c.humanCooldownActive ? 1 : 0}|${c.pausedCount || 0}|${c.repliedCount || 0}|${c.chatType || ""}|${autoReplyDotColor(c)}|${fmtShortAgo(c.lastActivityAt)}|${c.lastPreview || ""}|${channelMeta.isPluginChannel ? channelMeta.botName || channelMeta.channel : ""}`;
      })
      .join(";");

  if (arSig !== _lastArSidebarSig || !arListEl.firstElementChild) {
    _lastArSidebarSig = arSig;
    if (!chatFiltered.length) {
      arListEl.innerHTML = `<div class="cat-empty">${
        noiseCount > 0 ? `已降噪隐藏 ${noiseCount} 个未@群` : "暂无外部通道会话"
      }</div>`;
    } else {
      arListEl.innerHTML = chatFiltered
        .map((c) => {
          const isActive =
            (state.activeView?.kind === "autoreply" && state.activeView.id === c.sessionId) ||
            (state.splitView && state.secondaryView?.kind === "autoreply" && state.secondaryView.id === c.sessionId);
          const busy = c.processingCount > 0;
          const rightMeta = busy
            ? "生成中"
            : c.humanCooldownActive
              ? "冷却"
              : c.pausedCount > 0
                ? "暂停"
                : c.repliedCount > 0
                  ? `回${c.repliedCount}`
                  : c.chatType === "group"
                    ? "群"
                    : "";
          const channelMeta = getAutoReplyChannelMeta(c);
          const channelBadgeHtml = channelMeta.isPluginChannel ? renderPluginChannelBadge(channelMeta, { variant: "sidebar" }) : "";
          return `
        <button class="thread-row ${isActive ? "active" : ""}" data-nav-kind="autoreply" data-nav-id="${esc(c.sessionId)}">
          <div class="thread-row-main">
            <span class="thread-row-title">${esc(c.sessionTitle || c.sessionId)}</span>
            <span class="thread-row-right">
              ${renderStatusIndicator(busy, autoReplyDotColor(c))}
              <span class="thread-row-time">${fmtShortAgo(c.lastActivityAt)}</span>
            </span>
          </div>
          <div class="thread-row-sub">
            ${channelBadgeHtml}
            <span class="thread-row-preview">${esc(c.lastPreview || "暂无消息")}</span>
            ${rightMeta ? `<span class="thread-row-meta">${esc(rightMeta)}</span>` : ""}
          </div>
        </button>`;
        })
        .join("");
    }
  }
  syncMobileNavBadges();
  window.WorkbenchSidebarContextMenu?.syncOpenRowHighlight?.();
}

// ==================== Workspace Slot Orchestration ====================

const TIMELINE_SCROLL_BOTTOM_THRESHOLD = 80;
const TIMELINE_SCROLL_STATE_MAX = 240;

function getTimelineScrollStore() {
  if (!(state.timelineScrollState instanceof Map)) {
    state.timelineScrollState = new Map();
  }
  return state.timelineScrollState;
}

function resolveTimelineSlotName(container, explicitSlotName = "") {
  if (explicitSlotName === "primary" || explicitSlotName === "secondary") return explicitSlotName;
  const ds = container?.dataset?.slotName;
  if (ds === "primary" || ds === "secondary") return ds;
  if (container?.id === "secondaryPane") return "secondary";
  return "primary";
}

function makeTimelineScrollKey(slotName, draftKey) {
  const slot = slotName === "secondary" ? "secondary" : "primary";
  const key = String(draftKey || "").trim();
  return key ? `${slot}:${key}` : "";
}

function getTimelineDraftKey(container, timeline = null) {
  const tl = timeline || container?.querySelector?.("[data-timeline-scroll]") || null;
  const fromTimeline = tl?.getAttribute?.("data-timeline-key") || "";
  if (fromTimeline) return fromTimeline;
  const input = container?.querySelector?.("[data-composer-input]") || null;
  return input?.getAttribute?.("data-draft-key") || "";
}

function isTimelineScrollReady(container, timeline) {
  if (!timeline) return false;
  if (container?.classList?.contains?.("hidden")) return false;
  if (timeline.getAttribute?.("data-timeline-ready") === "0") return false;
  if (timeline.getAttribute?.("data-timeline-restored") === "0") return false;
  const sh = Number(timeline.scrollHeight) || 0;
  const ch = Number(timeline.clientHeight) || 0;
  if (sh <= 0 && ch <= 0) return false;
  return true;
}

function escapeTimelineAttrValue(val) {
  const str = String(val ?? "");
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(str);
  return str.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function getTimelineAnchorId(el) {
  if (!el || typeof el.getAttribute !== "function") return "";
  const msgId = el.getAttribute("data-msg-id");
  if (msgId) return `msg:${msgId}`;
  const auditId = el.getAttribute("data-audit-id");
  if (auditId) {
    const role = el.getAttribute("data-audit-role") || "";
    return `audit:${auditId}:${role}`;
  }
  return "";
}

function findTimelineAnchorEl(timeline, anchorId) {
  if (!timeline || !anchorId || typeof timeline.querySelector !== "function") return null;
  if (anchorId.startsWith("msg:")) {
    const msgId = anchorId.slice(4);
    if (!msgId) return null;
    return timeline.querySelector(`[data-msg-id="${escapeTimelineAttrValue(msgId)}"]`);
  }
  if (anchorId.startsWith("audit:")) {
    const rest = anchorId.slice(6);
    const sep = rest.lastIndexOf(":");
    const auditId = sep >= 0 ? rest.slice(0, sep) : rest;
    const role = sep >= 0 ? rest.slice(sep + 1) : "";
    if (!auditId) return null;
    const safeId = escapeTimelineAttrValue(auditId);
    if (role) {
      const exact = timeline.querySelector(
        `[data-audit-id="${safeId}"][data-audit-role="${escapeTimelineAttrValue(role)}"]`,
      );
      if (exact) return exact;
    }
    return timeline.querySelector(`[data-audit-id="${safeId}"]`);
  }
  return null;
}

function captureTimelineAnchor(timeline) {
  if (!timeline || typeof timeline.querySelectorAll !== "function") {
    return { anchorId: "", anchorOffset: 0 };
  }
  const rows = timeline.querySelectorAll("[data-msg-id], [data-audit-id]");
  if (!rows || !rows.length) return { anchorId: "", anchorOffset: 0 };

  const scRect = typeof timeline.getBoundingClientRect === "function" ? timeline.getBoundingClientRect() : null;
  if (scRect && scRect.height > 0) {
    for (let i = 0; i < rows.length; i++) {
      const el = rows[i];
      if (typeof el.getBoundingClientRect !== "function") continue;
      const r = el.getBoundingClientRect();
      if (!r || r.height <= 0) continue;
      if (r.bottom > scRect.top + 1) {
        const anchorId = getTimelineAnchorId(el);
        if (anchorId) {
          return { anchorId, anchorOffset: Math.round((r.top - scRect.top) * 100) / 100 };
        }
      }
    }
  }

  const curTop = Number(timeline.scrollTop) || 0;
  for (let i = 0; i < rows.length; i++) {
    const el = rows[i];
    const h = Number(el.offsetHeight) || 0;
    if (h <= 0) continue;
    const top = Number(el.offsetTop) || 0;
    if (top + h > curTop + 1) {
      const anchorId = getTimelineAnchorId(el);
      if (anchorId) {
        return { anchorId, anchorOffset: Math.round((top - curTop) * 100) / 100 };
      }
    }
  }
  return { anchorId: "", anchorOffset: 0 };
}

function setTimelineScrollTopProgrammatic(timeline, targetTop, { toBottom = false } = {}) {
  if (!timeline) return 0;
  const sh = Math.max(0, Number(timeline.scrollHeight) || 0);
  const ch = Math.max(0, Number(timeline.clientHeight) || 0);
  const maxTop = Math.max(0, sh - ch);
  if (toBottom) {
    // Setting scrollHeight lets real browsers clamp to exact subpixel bottom (including HiDPI);
    // fall back to maxTop if a synthetic/mock element does not clamp scrollTop on assignment.
    timeline.scrollTop = sh;
    if (ch > 0 && timeline.scrollTop > maxTop + 2) {
      timeline.scrollTop = maxTop;
    }
  } else {
    const raw = Math.max(0, Number(targetTop) || 0);
    const clamped = ch > 0 ? Math.min(maxTop, raw) : sh > 0 ? Math.min(sh, raw) : raw;
    timeline.scrollTop = clamped;
  }
  const actual = Math.max(0, Number(timeline.scrollTop) || 0);
  timeline._lastProgrammaticScrollTop = actual;
  timeline._programmaticScrollUntil = Date.now() + 180;
  return actual;
}

function applyTimelineScrollPosition(timeline, saved) {
  if (!timeline) return;
  if (!saved || saved.wasAtBottom) {
    setTimelineScrollTopProgrammatic(timeline, timeline.scrollHeight, { toBottom: true });
    return;
  }

  const targetTop = Math.max(0, Number(saved.scrollTop) || 0);
  setTimelineScrollTopProgrammatic(timeline, targetTop);

  // Align to saved message anchor if layout height changed (e.g. collapsible prose, resize, late images)
  if (saved.anchorId && targetTop > 1) {
    const anchorEl = findTimelineAnchorEl(timeline, saved.anchorId);
    if (anchorEl) {
      const scRect = typeof timeline.getBoundingClientRect === "function" ? timeline.getBoundingClientRect() : null;
      const elRect = typeof anchorEl.getBoundingClientRect === "function" ? anchorEl.getBoundingClientRect() : null;
      if (scRect && scRect.height > 0 && elRect && elRect.height > 0) {
        const curOffset = elRect.top - scRect.top;
        const delta = curOffset - (Number(saved.anchorOffset) || 0);
        if (Math.abs(delta) > 1.5) {
          setTimelineScrollTopProgrammatic(timeline, (Number(timeline.scrollTop) || 0) + delta);
        }
      } else if ((Number(anchorEl.offsetHeight) || 0) > 0 && Number.isFinite(Number(anchorEl.offsetTop))) {
        const curOffset = Number(anchorEl.offsetTop) - (Number(timeline.scrollTop) || 0);
        const delta = curOffset - (Number(saved.anchorOffset) || 0);
        if (Math.abs(delta) > 1.5) {
          setTimelineScrollTopProgrammatic(timeline, (Number(timeline.scrollTop) || 0) + delta);
        }
      }
    }
  }
}

function didScrollMoveAwayFromProgrammatic(timeline, pending = null) {
  if (!timeline || !Number.isFinite(timeline._lastProgrammaticScrollTop)) return false;
  const curTop = Math.max(0, Number(timeline.scrollTop) || 0);
  const expectedTop = timeline._lastProgrammaticScrollTop;
  if (Math.abs(curTop - expectedTop) <= 1.5) return false;
  const sh = Math.max(0, Number(timeline.scrollHeight) || 0);
  const ch = Math.max(0, Number(timeline.clientHeight) || 0);
  const maxTop = Math.max(0, sh - ch);
  // Layout growth (e.g. hiding attached bar) can clamp scrollTop down to the new maxTop without user input
  if (ch > 0 && expectedTop >= maxTop - 1.5 && Math.abs(curTop - maxTop) <= 2) return false;
  if (pending?.wasAtBottom && ch > 0 && sh - curTop - ch <= 2) return false;
  return true;
}

function saveTimelineScrollState(container, { slotName = "" } = {}) {
  if (!container) return null;
  const timeline = container.querySelector?.("[data-timeline-scroll]");
  if (!isTimelineScrollReady(container, timeline)) return null;
  const draftKey = getTimelineDraftKey(container, timeline);
  if (!draftKey) return null;
  const resolvedSlot = resolveTimelineSlotName(container, slotName);
  const scrollKey = makeTimelineScrollKey(resolvedSlot, draftKey);
  if (!scrollKey) return null;

  const store = getTimelineScrollStore();
  const scrollTop = Math.max(0, Number(timeline.scrollTop) || 0);
  const scrollHeight = Math.max(0, Number(timeline.scrollHeight) || 0);
  const clientHeight = Math.max(0, Number(timeline.clientHeight) || 0);

  // If leaving before post-render layout settles and neither user nor script changed scrollTop,
  // preserve the intended restore target instead of degrading wasAtBottom or anchor precision.
  const pending = timeline._pendingTimelineRestore;
  if (
    pending &&
    pending.scrollKey === scrollKey &&
    !pending.userScrolled &&
    !didScrollMoveAwayFromProgrammatic(timeline, pending)
  ) {
    if (pending.wasAtBottom) {
      const record = {
        scrollTop,
        wasAtBottom: true,
        scrollHeight,
        anchorId: "",
        anchorOffset: 0,
        updatedAt: Date.now(),
      };
      store.set(scrollKey, record);
      return record;
    }
    if (pending.savedRecord) {
      const preserved = { ...pending.savedRecord, updatedAt: Date.now() };
      store.set(scrollKey, preserved);
      return preserved;
    }
  }

  const wasAtBottom = scrollHeight - scrollTop - clientHeight < TIMELINE_SCROLL_BOTTOM_THRESHOLD;
  const anchor = wasAtBottom ? { anchorId: "", anchorOffset: 0 } : captureTimelineAnchor(timeline);
  const record = {
    scrollTop,
    wasAtBottom,
    scrollHeight,
    anchorId: anchor.anchorId,
    anchorOffset: anchor.anchorOffset,
    updatedAt: Date.now(),
  };
  store.set(scrollKey, record);

  if (store.size > TIMELINE_SCROLL_STATE_MAX) {
    let oldestKey = "";
    let oldestTs = Infinity;
    for (const [k, v] of store.entries()) {
      const ts = Number(v?.updatedAt) || 0;
      if (ts < oldestTs) {
        oldestTs = ts;
        oldestKey = k;
      }
    }
    if (oldestKey && oldestKey !== scrollKey) store.delete(oldestKey);
  }
  return record;
}

function clearTimelineScrollStabilizer(container) {
  if (typeof container?._timelineScrollStabilizeCleanup === "function") {
    container._timelineScrollStabilizeCleanup();
    container._timelineScrollStabilizeCleanup = null;
  }
}

function reapplyPendingTimelineScroll(container) {
  if (!container) return false;
  const timeline = container.querySelector?.("[data-timeline-scroll]");
  if (!timeline || timeline.isConnected === false) return false;
  const pending = timeline._pendingTimelineRestore;
  if (!pending || pending.userScrolled) return false;
  if (didScrollMoveAwayFromProgrammatic(timeline, pending)) {
    pending.userScrolled = true;
    timeline._pendingTimelineRestore = null;
    clearTimelineScrollStabilizer(container);
    return false;
  }
  applyTimelineScrollPosition(timeline, pending.savedRecord);
  return true;
}

function bindTimelineScrollTracking(container, timeline, { slotName = "primary", scrollKey = "", pendingRestore = null } = {}) {
  if (!container || !timeline) return;
  clearTimelineScrollStabilizer(container);

  let scrollSaveRaf = 0;
  let stabilizeRaf1 = 0;
  let stabilizeRaf2 = 0;
  let imgLoadRaf = 0;
  let imgWindowTimer = 0;
  let imgLoadBound = false;

  const stopStabilizer = () => {
    if (stabilizeRaf1 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(stabilizeRaf1);
    if (stabilizeRaf2 && typeof cancelAnimationFrame === "function") cancelAnimationFrame(stabilizeRaf2);
    if (imgLoadRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(imgLoadRaf);
    if (imgWindowTimer) clearTimeout(imgWindowTimer);
    stabilizeRaf1 = 0;
    stabilizeRaf2 = 0;
    imgLoadRaf = 0;
    imgWindowTimer = 0;
    if (imgLoadBound) {
      timeline.removeEventListener?.("load", onTimelineMediaLoad, true);
      imgLoadBound = false;
    }
    if (container._timelineScrollStabilizeCleanup === cleanupAll) {
      container._timelineScrollStabilizeCleanup = null;
    }
  };

  const cleanupAll = () => {
    stopStabilizer();
    if (scrollSaveRaf && typeof cancelAnimationFrame === "function") cancelAnimationFrame(scrollSaveRaf);
    scrollSaveRaf = 0;
  };

  const cancelPendingRestore = () => {
    if (timeline._pendingTimelineRestore) {
      timeline._pendingTimelineRestore.userScrolled = true;
      timeline._pendingTimelineRestore = null;
    }
    stopStabilizer();
  };

  const onTimelineMediaLoad = (ev) => {
    const tag = String(ev?.target?.tagName || "").toUpperCase();
    if (tag !== "IMG") return;
    if (!timeline._pendingTimelineRestore || timeline._pendingTimelineRestore.userScrolled) {
      stopStabilizer();
      return;
    }
    if (typeof requestAnimationFrame === "function") {
      if (imgLoadRaf) return;
      imgLoadRaf = requestAnimationFrame(() => {
        imgLoadRaf = 0;
        if (container.querySelector?.("[data-timeline-scroll]") !== timeline) {
          stopStabilizer();
          return;
        }
        reapplyPendingTimelineScroll(container);
      });
    } else {
      reapplyPendingTimelineScroll(container);
    }
  };

  const flushScrollSave = () => {
    scrollSaveRaf = 0;
    if (timeline.isConnected === false || container.querySelector?.("[data-timeline-scroll]") !== timeline) return;
    saveTimelineScrollState(container, { slotName });
  };

  if (typeof timeline.addEventListener === "function") {
    timeline.addEventListener("wheel", cancelPendingRestore, { passive: true });
    timeline.addEventListener("touchstart", cancelPendingRestore, { passive: true });
    timeline.addEventListener("pointerdown", cancelPendingRestore, { passive: true });
    timeline.addEventListener(
      "scroll",
      () => {
        const isProgrammaticEcho =
          Date.now() < (timeline._programmaticScrollUntil || 0) &&
          Number.isFinite(timeline._lastProgrammaticScrollTop) &&
          !didScrollMoveAwayFromProgrammatic(timeline, timeline._pendingTimelineRestore);
        if (isProgrammaticEcho) return;
        cancelPendingRestore();
        if (typeof requestAnimationFrame === "function") {
          if (scrollSaveRaf) return;
          scrollSaveRaf = requestAnimationFrame(flushScrollSave);
        } else {
          flushScrollSave();
        }
      },
      { passive: true },
    );
  }

  if (pendingRestore && scrollKey) {
    timeline._pendingTimelineRestore = pendingRestore;
    container._timelineScrollStabilizeCleanup = cleanupAll;

    if (typeof timeline.addEventListener === "function") {
      timeline.addEventListener("load", onTimelineMediaLoad, true);
      imgLoadBound = true;
      if (typeof setTimeout === "function") {
        imgWindowTimer = setTimeout(() => {
          imgWindowTimer = 0;
          if (timeline._pendingTimelineRestore === pendingRestore) {
            timeline._pendingTimelineRestore = null;
          }
          stopStabilizer();
        }, 1500);
      }
    }

    if (typeof requestAnimationFrame === "function") {
      stabilizeRaf1 = requestAnimationFrame(() => {
        stabilizeRaf1 = 0;
        if (container.querySelector?.("[data-timeline-scroll]") !== timeline) {
          stopStabilizer();
          return;
        }
        if (!reapplyPendingTimelineScroll(container)) return;
        stabilizeRaf2 = requestAnimationFrame(() => {
          stabilizeRaf2 = 0;
          if (container.querySelector?.("[data-timeline-scroll]") !== timeline) {
            stopStabilizer();
            return;
          }
          reapplyPendingTimelineScroll(container);
        });
      });
    }
  } else {
    timeline._pendingTimelineRestore = null;
    container._timelineScrollStabilizeCleanup = cleanupAll;
  }
}

function captureComposerState(container, { slotName = "" } = {}) {
  const input = container?.querySelector?.("[data-composer-input]");
  const timeline = container?.querySelector?.("[data-timeline-scroll]");
  const draftKey = input?.getAttribute("data-draft-key") || getTimelineDraftKey(container, timeline);
  if (input && draftKey) {
    state.drafts.set(draftKey, input.value);
  }
  const resolvedSlot = resolveTimelineSlotName(container, slotName);
  const timelineScroll = saveTimelineScrollState(container, { slotName: resolvedSlot });
  return {
    draftKey,
    slotName: resolvedSlot,
    wasFocused: Boolean(input && typeof document !== "undefined" && document.activeElement === input),
    selStart: input && typeof document !== "undefined" && document.activeElement === input ? input.selectionStart : null,
    selEnd: input && typeof document !== "undefined" && document.activeElement === input ? input.selectionEnd : null,
    wasAtBottom: timelineScroll
      ? timelineScroll.wasAtBottom
      : !timeline || timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight < TIMELINE_SCROLL_BOTTOM_THRESHOLD,
    prevScrollTop: timelineScroll ? timelineScroll.scrollTop : timeline ? timeline.scrollTop : 0,
    timelineScroll,
  };
}

function autoResizeTextarea(el) {
  if (!el) return;
  const expanded = el.closest(".t3-composer-box")?.classList.contains("is-expanded");
  const isNewHome = Boolean(el.closest(".new-chat-pane"));
  const minH = expanded ? 180 : isNewHome ? 62 : 52;
  const maxH = expanded ? 360 : 200;
  el.style.height = "auto";
  el.style.height = `${Math.min(maxH, Math.max(minH, el.scrollHeight))}px`;
}

function restoreComposerState(container, snap, expectedDraftKey, { slotName = "", skipTimelineScroll = false } = {}) {
  const resolvedSlot = resolveTimelineSlotName(container, slotName || snap?.slotName || "");
  const input = container?.querySelector?.("[data-composer-input]");
  if (input && expectedDraftKey) {
    if (state.drafts.has(expectedDraftKey)) {
      const savedDraft = state.drafts.get(expectedDraftKey);
      if (input.value !== savedDraft) {
        input.value = savedDraft;
      }
    }
    window.WorkbenchSelectionComment?.syncComposerComments?.(container, expectedDraftKey);
    autoResizeTextarea(input);
    if (!input._draftSyncBound) {
      input._draftSyncBound = true;
      input.addEventListener("input", () => {
        state.drafts.set(expectedDraftKey, input.value);
        autoResizeTextarea(input);
      });
    }
    if (snap?.wasFocused && snap?.draftKey === expectedDraftKey) {
      input.focus();
      if (snap.selStart !== null && snap.selEnd !== null) {
        try {
          input.setSelectionRange(snap.selStart, snap.selEnd);
        } catch {}
      }
    }
  }

  const timeline = container?.querySelector?.("[data-timeline-scroll]");
  if (!timeline) {
    clearTimelineScrollStabilizer(container);
    return;
  }

  const timelineDraftKey = expectedDraftKey || getTimelineDraftKey(container, timeline);
  if (timelineDraftKey && !timeline.getAttribute?.("data-timeline-key")) {
    timeline.setAttribute?.("data-timeline-key", timelineDraftKey);
  }
  const scrollKey = makeTimelineScrollKey(resolvedSlot, timelineDraftKey);
  const store = getTimelineScrollStore();
  const saved = scrollKey ? store.get(scrollKey) || null : null;
  const ready = timeline.getAttribute?.("data-timeline-ready") !== "0";

  timeline.setAttribute?.("data-timeline-restored", "1");

  if (!skipTimelineScroll && ready) {
    applyTimelineScrollPosition(timeline, saved);
    const pendingRestore = {
      scrollKey,
      wasAtBottom: !saved || Boolean(saved.wasAtBottom),
      savedRecord: saved ? { ...saved } : null,
      userScrolled: false,
    };
    bindTimelineScrollTracking(container, timeline, {
      slotName: resolvedSlot,
      scrollKey,
      pendingRestore,
    });
  } else {
    bindTimelineScrollTracking(container, timeline, {
      slotName: resolvedSlot,
      scrollKey,
      pendingRestore: null,
    });
  }
}

function normalizeCwdPath(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  return s.length > 1 ? s.replace(/\/+$/, "") : s;
}

function getCwdSuggestions(currentCwd = "", activeWorkspace = null) {
  const items = [];
  const seen = new Set();
  const addItem = (rawPath, label, tag) => {
    const cleanPath = normalizeCwdPath(rawPath);
    if (!cleanPath || seen.has(cleanPath)) return false;
    seen.add(cleanPath);
    items.push({
      path: cleanPath,
      label: String(label || "").trim() || shortDirLabel(cleanPath),
      tag,
    });
    return true;
  };

  // 0a) Active workspace folders take top priority
  if (activeWorkspace) {
    for (const entry of getWorkspaceFolderEntries(activeWorkspace)) {
      addItem(entry.path, entry.name, "当前工作区");
    }
  }

  // 0b) Other configured workspaces' folders
  for (const ws of state.workspaces || []) {
    if (activeWorkspace && ws.id === activeWorkspace.id) continue;
    for (const entry of getWorkspaceFolderEntries(ws)) {
      addItem(entry.path, entry.name, ws.name || "工作区");
    }
  }

  // 1) Configured mrReview.repoMap entries
  const repoMap = state.config?.mrReview?.repoMap;
  if (repoMap && typeof repoMap === "object") {
    for (const [repoName, dirPath] of Object.entries(repoMap)) {
      if (typeof dirPath === "string") {
        addItem(dirPath, repoName || shortDirLabel(dirPath), "仓库");
      }
    }
  }

  // 2) Global default CWD
  const globalCwd =
    state.config?.collab?.defaultCwd ||
    state.config?.collab?.cwd ||
    state.config?.agent?.cwd ||
    "";
  if (globalCwd) {
    addItem(globalCwd, shortDirLabel(globalCwd), "默认");
  }

  // 3) Recently used chat CWDs (sorted by updatedAt desc, up to 8)
  const recentChats = [...(state.chats || [])].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  let recentAdded = 0;
  for (const c of recentChats) {
    if (recentAdded >= 8) break;
    const mod = (c.members || []).find((m) => m.role === "moderator") || c.members?.[0];
    const p = c.defaultCwd || mod?.effectiveCwd || "";
    if (p && addItem(p, shortDirLabel(p), "最近")) {
      recentAdded++;
    }
  }

  return items;
}

function getEffectiveNewChatSettings() {
  const explicitNoWorkspace = state.newChat.workspaceId === WORKSPACE_NONE;
  const workspace = explicitNoWorkspace ? null : getWorkspaceById(state.newChat.workspaceId);
  const workspaceId = explicitNoWorkspace ? WORKSPACE_NONE : workspace ? workspace.id : "";
  const wsFirstFolder = workspace && Array.isArray(workspace.folders) && workspace.folders.length
    ? normalizeCwdPath(workspace.folders[0])
    : "";
  const cwd =
    state.newChat.cwd ||
    wsFirstFolder ||
    state.config?.collab?.defaultCwd ||
    state.config?.collab?.cwd ||
    state.config?.agent?.cwd ||
    "";
  const provider = normalizeCliProviderId(
    state.newChat.provider ||
      getDefaultCliProviderId() ||
      state.config?.collab?.moderatorProvider ||
      state.config?.agent?.provider ||
      "agy",
  );
  const model =
    state.newChat.model ||
    (provider === "agy"
      ? state.config?.collab?.moderatorModel ||
        state.config?.agent?.model ||
        getProviderDefaultModel("agy")
      : getProviderDefaultModel(provider));
  const effort =
    state.newChat.effort ||
    (provider !== "agy" ? getProviderDefaultEffort(provider, model) : "");
  const mode = MODE_META[state.newChat.mode] ? state.newChat.mode : "auto";
  return { workspaceId, workspace, explicitNoWorkspace, cwd, provider, model, effort, mode };
}

function updateNewChatSettings(patch = {}) {
  if (patch.workspaceId !== undefined) {
    const rawWsId = String(patch.workspaceId || "").trim();
    if (rawWsId === WORKSPACE_NONE) {
      state.newChat.workspaceId = WORKSPACE_NONE;
      savePref("workbench_new_chat_workspace", WORKSPACE_NONE);
    } else {
      const ws = getWorkspaceById(rawWsId);
      state.newChat.workspaceId = ws ? ws.id : "";
      savePref("workbench_new_chat_workspace", state.newChat.workspaceId);
      if (ws && patch.cwd === undefined && Array.isArray(ws.folders) && ws.folders.length > 0) {
        const curNorm = normalizeCwdPath(state.newChat.cwd);
        const alreadyInWs = ws.folders.some((f) => normalizeCwdPath(f) === curNorm);
        if (!alreadyInWs) {
          state.newChat.cwd = normalizeCwdPath(ws.folders[0]);
          savePref("workbench_new_chat_cwd", state.newChat.cwd);
        }
      }
    }
  }
  if (patch.cwd !== undefined) {
    state.newChat.cwd = String(patch.cwd || "").trim();
    savePref("workbench_new_chat_cwd", state.newChat.cwd);
  }
  if (patch.provider !== undefined) {
    state.newChat.provider = normalizeCliProviderId(patch.provider);
    savePref("workbench_new_chat_provider", state.newChat.provider);
  }
  if (patch.model !== undefined) {
    state.newChat.model = String(patch.model || "").trim();
    savePref("workbench_new_chat_model", state.newChat.model);
  }
  if (patch.effort !== undefined) {
    state.newChat.effort = String(patch.effort || "").trim().toLowerCase();
    savePref("workbench_new_chat_effort", state.newChat.effort);
  }
  if (patch.mode !== undefined) {
    const nextMode = MODE_META[patch.mode] ? patch.mode : "auto";
    state.newChat.mode = nextMode;
    savePref("workbench_new_chat_mode", nextMode);
  }
  renderWorkspace();
  if (
    patch.workspaceId !== undefined ||
    patch.cwd !== undefined ||
    patch.provider !== undefined ||
    patch.model !== undefined ||
    patch.effort !== undefined
  ) {
    if (typeof triggerPoolPrewarm === "function") {
      triggerPoolPrewarm();
    }
  }
}

function toggleNewChatRole(role, { silent = true } = {}) {
  if (role !== "dev" && role !== "qa") return;
  const wasActive = state.newChat.roles.has(role);
  if (wasActive) state.newChat.roles.delete(role);
  else state.newChat.roles.add(role);
  renderWorkspace();
  const nextInput = document.querySelector("#primaryPane [data-composer-input]");
  if (nextInput && document.activeElement !== nextInput) {
    nextInput.focus();
  }
  if (!silent) {
    const label = role === "dev" ? "研发" : "测试";
    showToast(wasActive ? `已取消预拉「${label}」角色` : `已勾选预拉「${label}」角色`);
  }
}

function computeViewRenderKey(view) {
  if (!view || view.kind === "new") {
    const eff = getEffectiveNewChatSettings();
    const rolesSig = [...state.newChat.roles].sort().join(",");
    const wsSig = eff.workspace
      ? `${eff.workspace.id}:${eff.workspace.name}:${eff.workspace.color || ""}:${(eff.workspace.folders || []).join(";")}`
      : eff.workspaceId || "";
    return [
      "new",
      wsSig,
      state.workspaces.length,
      eff.cwd,
      eff.provider,
      eff.model,
      eff.effort,
      eff.mode,
      rolesSig,
      state.newChat.submitting ? 1 : 0,
      getModelsCatalogRenderSig(),
    ].join("|");
  }
  if (view.kind === "plugin") {
    return `plugin|${view.id || ""}`;
  }
  if (view.kind === "inbox") {
    return "inbox";
  }
  if (view.kind === "automations") {
    return "automations";
  }
  if (view.kind === "chat") {
    const c = state.chats.find((x) => x.id === view.id);
    if (!c) return `chat-missing|${view.id}`;
    const resolvedWs = resolveChatWorkspace(c);
    const chatWsSig = resolvedWs
      ? `${resolvedWs.id}:${resolvedWs.name}:${resolvedWs.color || ""}:${(resolvedWs.folders || []).join(";")}`
      : "";
    const membersSig = (c.members || [])
      .map(
        (m) =>
          `${m.id}:${m.role}:${m.label}:${m.specialty || ""}:${(m.ownedPaths || []).join(";")}:${m.currentTask || ""}:${m.dynamic ? 1 : 0}:${m.allocatedBy || ""}:${m.instanceIndex || 0}:${m.isolateWorktree ? 1 : 0}:${m.worktreePath || ""}:${m.status}:${m.runtime?.busy ? m.runtime?.startedAt || 1 : 0}:${m.runtime?.activeBatchId || ""}:${m.provider || ""}:${m.effectiveModel || ""}:${m.effort || ""}:${m.mode || ""}:${m.effectiveCwd || ""}:${extractReviewerUserId(m.mr?.currentReviewer)}:${m.mr?.autoMerge ? 1 : 0}:${m.mr?.round || 0}:${m.mr?.checkpointsSummary?.checkedAt || 0}`,
      )
      .join(",");
    const dispatchSig = c.activeDispatch
      ? `${c.activeDispatch.id}:${c.activeDispatch.status}:${(c.activeDispatch.tasks || []).map((t) => `${t.taskId || t.memberId}:${t.status}`).join(",")}`
      : "";
    const scalingSig = c.scaling
      ? `${c.scaling.enabled ? 1 : 0}:${c.scaling.maxDev || 0}:${c.scaling.maxQa || 0}:${c.scaling.maxTotalDynamic || 0}`
      : "";
    const teamStatsSig = c.teamStats
      ? `${c.teamStats.devCount}:${c.teamStats.devBusy}:${c.teamStats.qaCount}:${c.teamStats.qaBusy}:${c.teamStats.dynamicCount}`
      : "";
    const recoverySig = computeChatRecoverySig(c);
    const linked = getLinkedSession(c);
    const tl = c.timeline || [];
    return [
      "chat",
      c.id,
      c._summary ? 1 : 0,
      c.title,
      c.status,
      c.pinned ? 1 : 0,
      Number(c.pinnedAt) || 0,
      c.workspaceId || "",
      chatWsSig,
      c.defaultCwd || "",
      c.permissionMode || "",
      Array.isArray(c.pendingPermissions) ? c.pendingPermissions.map((p) => p?.id || "").join(",") : "",
      linked?.sessionId || "",
      linked?.autoReplyOnComplete ? 1 : 0,
      state.splitView ? 1 : 0,
      state.expandTraces ? 1 : 0,
      state.forceExpandAllRows ? 1 : 0,
      state.chatStreamMode || "focus",
      state.groupMembersOpen ? 1 : 0,
      state.chatMemberFilter.get(c.id) || "",
      state.chatEditingMember.get(c.id) || "",
      state.chatReplyTo.get(c.id)?.id || "",
      tl.length,
      tl[tl.length - 1]?.id || "",
      tl[tl.length - 1]?.actions?.length || 0,
      tl[tl.length - 1]?.meta?.eventType || "",
      dispatchSig,
      scalingSig,
      teamStatsSig,
      recoverySig,
      membersSig,
    ].join("|");
  }
  if (view.kind === "autoreply") {
    const c = getMergedAutoReplyChats().find((x) => x.sessionId === view.id);
    if (!c) return `ar-missing|${view.id}`;
    const last = c.entries[c.entries.length - 1];
    const openTraces = [...state.inlineAuditTraceOpen]
      .map((eid) => {
        const ent = c.entries.find((x) => x.id === eid);
        const cid = ent?.routing?.conversationId || "";
        const tr = cid ? state.conversationTraces.get(cid) : null;
        return `${eid}:${tr?.loading ? "L" : tr?.loaded ? (tr.found ? tr.turns?.length || 0 : "0") : "P"}`;
      })
      .join(",");
    const openDispatches = [...state.autoReplyDispatchOpen].join(",");
    const processingSig = c.entries
      .filter((x) => x.status === "processing")
      .map(
        (x) =>
          `${x.id}:${x.liveActivity || ""}:${computeLiveWorkLogSig(x.liveWorkLog, x.liveActivity)}:${x.updatedAt || 0}`,
      )
      .join(",");
    const escalatedSig = c.entries
      .filter((x) => x && x.escalatedChatId)
      .map((x) => `${x.id}:${x.escalatedChatId}`)
      .join(",");
    return [
      "autoreply",
      state.splitView ? 1 : 0,
      state.expandTraces ? 1 : 0,
      state.forceExpandAllRows ? 1 : 0,
      c.sessionId,
      c.channel || "",
      extractChannelBindingId(c),
      extractChannelBotName(c),
      c.entries.length,
      c.repliedCount || 0,
      c.pausedCount || 0,
      c.errorCount || 0,
      c.skippedCount || 0,
      escalatedSig,
      last?.id || "",
      last?.status || "",
      last?.updatedAt || 0,
      last?.escalatedChatId || "",
      last?.status === "processing"
        ? computeLiveWorkLogSig(last?.liveWorkLog, last?.liveActivity)
        : last?.liveWorkLog?.length || 0,
      processingSig,
      c.humanCooldownActive ? 1 : 0,
      (c.threadInfo?.conversations || []).length,
      state.autoReplyComposerMode,
      state.autoReplyThreadsOpen.has(c.sessionId) ? 1 : 0,
      state.composerExpanded.has(`autoreply:${c.sessionId}`) ? 1 : 0,
      openTraces,
      openDispatches,
    ].join("|");
  }
  return "unknown";
}

function renderNewChatPane(container) {
  const slotName = container?.dataset?.slotName || (container?.id === "secondaryPane" ? "secondary" : "primary");
  if (state.liveRenderKeys && Object.prototype.hasOwnProperty.call(state.liveRenderKeys, slotName)) {
    state.liveRenderKeys[slotName] = "";
  }
  const prevComposer = captureComposerState(container);
  const draftKey = "new-chat";
  const eff = getEffectiveNewChatSettings();
  const hasDev = state.newChat.roles.has("dev");
  const hasQa = state.newChat.roles.has("qa");
  const submitting = Boolean(state.newChat.submitting);

  const activeWs = eff.workspace;
  const dirLabel = eff.cwd ? shortDirLabel(eff.cwd) : "";
  const wsCwdLabel = activeWs
    ? dirLabel && activeWs.name.trim().toLowerCase() !== dirLabel.trim().toLowerCase()
      ? `${activeWs.name} · ${dirLabel}`
      : activeWs.name
    : dirLabel || "选择工作区 / 目录";
  const wsCwdTitle = [
    activeWs ? `工作区：${activeWs.name}` : "工作区：未分组",
    eff.cwd ? `目录：${eff.cwd}` : "",
    "点击切换工作区或具体目录",
  ]
    .filter(Boolean)
    .join("\n");

  const activeRoleTagsHtml =
    hasDev || hasQa
      ? `<div class="new-chat-role-pills" role="group" aria-label="已预设初始角色">
          ${
            hasDev
              ? `<button type="button" class="new-chat-role-pill active" data-new-role="dev" aria-pressed="true" title="点击取消预拉「研发」角色">
                   <span>+ 研发</span><span class="new-chat-role-x" aria-hidden="true">×</span>
                 </button>`
              : ""
          }
          ${
            hasQa
              ? `<button type="button" class="new-chat-role-pill active" data-new-role="qa" aria-pressed="true" title="点击取消预拉「测试」角色">
                   <span>+ 测试</span><span class="new-chat-role-x" aria-hidden="true">×</span>
                 </button>`
              : ""
          }
        </div>`
      : "";

  const subfooterLeftHtml = `
    <button type="button" class="new-chat-ws-pill ${activeWs || eff.cwd ? "is-selected" : ""}" data-t3-ws-cwd-btn aria-haspopup="menu" aria-expanded="false" title="${esc(wsCwdTitle)}">
      <span class="new-chat-ws-pill-icon" aria-hidden="true">${SVG.folderSm}</span>
      <span class="new-chat-ws-pill-name">${esc(wsCwdLabel)}</span>
      ${SVG.chevronDown}
    </button>
    ${activeRoleTagsHtml}`;

  const composerHtml = renderT3ComposerHtml({
    draftKey,
    containerClass: "new-chat-composer-container",
    placeholder: "描述你想推进的任务或问题...",
    provider: eff.provider,
    model: eff.model,
    effort: eff.effort,
    mode: eff.mode,
    cwd: "",
    cwdEditable: false,
    busy: false,
    showModelControls: true,
    allowAttachments: true,
    showMentionPopover: true,
    showAtButton: false,
    showRefChatButton: true,
    subfooterLeftHtml,
    subfooterRightHint: "",
    sendBtnTitle: submitting ? "正在创建对话..." : "创建并发送 (Enter)",
    sendBtnAttr: `data-send-new-chat${submitting ? " disabled" : ""}`,
  });

  container.innerHTML = `
    <div class="chat-pane new-chat-pane">
      <header class="chat-topbar new-chat-topbar" data-window-drag-region>
        <div class="topbar-left">
          ${renderMobileNavBtnHtml()}
          ${renderSidebarExpandBtnHtml()}
        </div>
        <div class="topbar-actions new-chat-mobile-actions">
          <button type="button" class="icon-btn mobile-only-btn" data-mobile-quick-search title="全局搜索" aria-label="全局搜索">${SVG.search}</button>
        </div>
      </header>
      <div class="new-chat-body">
        <div class="new-chat-stage">
          <div class="new-chat-hero">
            <h1 class="new-chat-title">今天想一起推进什么？</h1>
          </div>
          <div class="new-chat-composer-wrap">
            ${composerHtml}
          </div>
        </div>
      </div>
    </div>`;

  container.querySelector("[data-mobile-quick-search]")?.addEventListener("click", () => {
    closeMobileDrawer();
    window.WorkbenchGlobalSearch?.open?.();
  });

  restoreComposerState(container, prevComposer, draftKey);

  const sendBtn = container.querySelector("[data-send-new-chat]");
  const newInput = container.querySelector("[data-composer-input]");
  const newPopover = container.querySelector("[data-mention-popover]");
  let t3Ctrl = null;

  const newMentionCtrl = createChatMentionController({
    input: newInput,
    popover: newPopover,
    draftKey,
    scopeKey: "new-chat",
    getChat: () => null,
    getCwd: () => getEffectiveNewChatSettings().cwd || "",
    getMembers: () => [],
    excludeChatId: "",
    getT3Ctrl: () => t3Ctrl,
  });

  const submitNewChat = async () => {
    if (state.newChat.submitting) return;
    t3Ctrl?.cancelVoiceRefine?.();
    t3Ctrl?.stopVoice?.();
    newMentionCtrl.close();
    const liveInput = container.querySelector("[data-composer-input]");
    const text = (
      liveInput && liveInput.getAttribute("data-draft-key") === draftKey
        ? liveInput.value
        : state.drafts.get(draftKey) || ""
    ).trim();
    const attachments = getDraftAttachments(draftKey);
    if (!text && !attachments.length) return;

    const curEff = getEffectiveNewChatSettings();
    state.newChat.submitting = true;
    renderWorkspace();

    try {
      const effectiveSubmitWsId =
        curEff.workspaceId === WORKSPACE_NONE
          ? WORKSPACE_NONE
          : curEff.workspaceId || "";
      const res = await api("/api/chats", {
        method: "POST",
        body: JSON.stringify({
          workspaceId: effectiveSubmitWsId,
          defaultCwd: curEff.cwd,
          initialRoles: [...state.newChat.roles],
          initialPrompt: text,
          initialAttachments: attachments.map(({ localText, ...rest }) => rest),
          provider: curEff.provider,
          moderatorProvider: curEff.provider,
          model: curEff.model,
          moderatorModel: curEff.model,
          effort: curEff.effort || "",
          moderatorEffort: curEff.effort || "",
          mode: curEff.mode || "auto",
          moderatorMode: curEff.mode || "auto",
        }),
      });
      const curInput = container.querySelector("[data-composer-input]");
      if (curInput && curInput.getAttribute("data-draft-key") === draftKey) {
        curInput.value = "";
      }
      state.drafts.delete(draftKey);
      setDraftAttachments(draftKey, []);
      state.newChat.roles.clear();
      state.newChat.submitting = false;
      if (res.chat) {
        if (res.chat.workspaceId && res.chat.workspaceId !== WORKSPACE_NONE) {
          uncollapseWorkspace(res.chat.workspaceId);
        } else if (res.chat.workspaceId === WORKSPACE_NONE) {
          uncollapseWorkspace("__ungrouped__");
        }
        upsertChatInState(res.chat);
        navigateTo({ kind: "chat", id: res.chat.id }, { force: true });
      } else {
        renderWorkspace();
      }
    } catch (err) {
      state.newChat.submitting = false;
      renderWorkspace();
      showToast(`创建失败: ${err.message}`, true);
    }
  };

  t3Ctrl = bindT3Composer(container, {
    draftKey,
    paneKind: "new",
    provider: eff.provider,
    model: eff.model,
    effort: eff.effort,
    mode: eff.mode,
    cwd: eff.cwd,
    activeWorkspace: eff.workspace,
    allowAttachments: true,
    showAtOption: false,
    showRefChatOption: true,
    enterToSend: true,
    onSend: submitNewChat,
    onUpdateSettings: (patch) => {
      updateNewChatSettings(patch);
    },
    onOpenRefChatPicker: () => {
      newMentionCtrl.close();
      openChatRefPickerForDraft({ draftKey, excludeChatId: "", container, t3Ctrl });
    },
    onInputChange: () => {
      newMentionCtrl.syncFromInput();
      if (typeof triggerPoolPrewarm === "function") {
        triggerPoolPrewarm();
      }
    },
    onBeforeKeydown: (ev) => newMentionCtrl.handleKeydown(ev),
    onSlashCommand: async (cmd, arg = "") => {
      if (cmd === "/ref") {
        newMentionCtrl.close();
        openChatRefPickerForDraft({ draftKey, excludeChatId: "", container, t3Ctrl, initialQuery: arg });
        return;
      }
      if (cmd === "/plan") {
        updateNewChatSettings({ mode: "plan" });
        showToast("已切换为 Plan 规划模式");
        container.querySelector("[data-composer-input]")?.focus();
        return;
      }
      if (cmd === "/auto") {
        updateNewChatSettings({ mode: "auto" });
        showToast("已切换为 Auto 全自动模式");
        container.querySelector("[data-composer-input]")?.focus();
        return;
      }
      if (cmd === "/dev") {
        toggleNewChatRole("dev", { silent: false });
        return;
      }
      if (cmd === "/qa") {
        toggleNewChatRole("qa", { silent: false });
        return;
      }
    },
  });

  if (newInput) {
    newInput.addEventListener("focus", () => {
      if (typeof triggerPoolPrewarm === "function") {
        triggerPoolPrewarm();
      }
    });
    newInput.addEventListener("click", () => newMentionCtrl.syncFromInput());
    newInput.addEventListener("blur", () => {
      setTimeout(() => {
        if (document.activeElement !== newInput) newMentionCtrl.close();
      }, 150);
    });
  }

  sendBtn?.addEventListener("click", () => {
    if (!state.newChat.submitting) {
      t3Ctrl.handleSubmit();
    }
  });

  container.querySelectorAll("[data-new-role]").forEach((btn) => {
    btn.addEventListener("mousedown", (ev) => {
      ev.preventDefault();
    });
    btn.addEventListener("click", () => {
      const role = btn.getAttribute("data-new-role");
      if (!role) return;
      toggleNewChatRole(role, { silent: true });
    });
  });
}

const _arStructuralKeys = { primary: "", secondary: "" };

function computeAutoReplyStructuralKey(c) {
  if (!c) return "";
  const entries = c.entries || [];
  const last = entries[entries.length - 1];
  const openTraces = [...state.inlineAuditTraceOpen]
    .map((eid) => {
      const ent = entries.find((x) => x.id === eid);
      const cid = ent?.routing?.conversationId || "";
      const tr = cid ? state.conversationTraces.get(cid) : null;
      return `${eid}:${tr?.loading ? "L" : tr?.loaded ? (tr.found ? tr.turns?.length || 0 : "0") : "P"}`;
    })
    .join(",");
  const openDispatches = [...state.autoReplyDispatchOpen].join(",");
  const processingIds = entries
    .filter((x) => x.status === "processing")
    .map((x) => x.id)
    .join(",");
  const escalatedSig = entries
    .filter((x) => x && x.escalatedChatId)
    .map((x) => `${x.id}:${x.escalatedChatId}`)
    .join(",");
  return [
    "autoreply-struct",
    state.splitView ? 1 : 0,
    state.expandTraces ? 1 : 0,
    state.forceExpandAllRows ? 1 : 0,
    c.sessionId,
    c.channel || "",
    extractChannelBindingId(c),
    extractChannelBotName(c),
    entries.length,
    c.repliedCount || 0,
    c.pausedCount || 0,
    c.errorCount || 0,
    c.skippedCount || 0,
    escalatedSig,
    last?.id || "",
    last?.status || "",
    last?.status === "processing" ? "" : last?.updatedAt || 0,
    last?.escalatedChatId || "",
    processingIds,
    c.humanCooldownActive ? 1 : 0,
    (c.threadInfo?.conversations || []).length,
    state.autoReplyComposerMode,
    state.autoReplyThreadsOpen.has(c.sessionId) ? 1 : 0,
    state.composerExpanded.has(`autoreply:${c.sessionId}`) ? 1 : 0,
    openTraces,
    openDispatches,
  ].join("|");
}

function updateAutoReplyLiveAreaInPlace(container, chat) {
  if (!container || !chat) return false;
  const entries = Array.isArray(chat.entries) ? chat.entries : [];
  const processingEntries = entries.filter((x) => x && x.status === "processing");
  const existingRows = [...container.querySelectorAll(".ar-row-processing[data-audit-id]")];
  if (existingRows.length !== processingEntries.length || processingEntries.length === 0) {
    return false;
  }
  const rowById = new Map();
  for (const row of existingRows) {
    rowById.set(row.getAttribute("data-audit-id") || "", row);
  }
  for (const e of processingEntries) {
    if (!rowById.has(e.id)) return false;
  }

  const scroller = container.querySelector("[data-timeline-scroll]");
  const wasAtBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;

  for (const e of processingEntries) {
    const rowEl = rowById.get(e.id);
    if (!rowEl) return false;
    const liveWl = Array.isArray(e.liveWorkLog) ? e.liveWorkLog : [];
    const arFallbackText =
      (typeof normalizeLiveActivityText === "function"
        ? normalizeLiveActivityText(e.liveActivity)
        : String(e.liveActivity || "").trim()) || "正在思考并生成回复...";
    const nextSig = `${e.liveActivity || ""}|${computeLiveWorkLogSig(liveWl, e.liveActivity)}|${state.workGroupState.get(`live:ar:${e.id}`) ? 1 : 0}`;
    const cardBody = rowEl.querySelector(".gc-live-card-body");
    if (cardBody && cardBody.dataset.arLiveSig !== nextSig) {
      cardBody.dataset.arLiveSig = nextSig;
      cardBody.innerHTML = liveWl.length
        ? renderWorkLogGroup(liveWl, {
            groupId: `live:ar:${e.id}`,
            isLive: true,
            titlePrefix: "正在思考并生成回复...",
            fallbackActivity: e.liveActivity || "",
            compactDefault: true,
          })
        : `<div class="gc-typing-line">
             <span class="gc-typing-dots"><span></span><span></span><span></span></span>
             <span class="shimmer-text" title="${esc(arFallbackText)}">${esc(arFallbackText)}</span>
           </div>`;
      bindWorkLogInteractions(cardBody);
    }
    const timeEl = rowEl.querySelector(".gc-msg-head .gc-msg-time");
    if (timeEl && e.receivedAt) {
      timeEl.textContent = fmtDuration(Math.max(0, Date.now() - e.receivedAt));
    }
  }

  if (scroller && wasAtBottom && !shouldSuppressTimelineAutoScroll(container, "autoreply", chat.sessionId)) {
    if (typeof setTimelineScrollTopProgrammatic === "function") {
      setTimelineScrollTopProgrammatic(scroller, scroller.scrollHeight, { toBottom: true });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
    if (typeof saveTimelineScrollState === "function") {
      saveTimelineScrollState(container);
    }
  }
  window.WorkbenchSelectionComment?.syncComposerComments?.(container, `autoreply:${chat.sessionId}`);
  return true;
}

function renderSlot(slotName, container, view, { force = false } = {}) {
  if (container?.dataset) container.dataset.slotName = slotName;
  const nextKey = computeViewRenderKey(view);
  if (!force && state.slotKeys[slotName] === nextKey && container.firstElementChild) {
    updateLiveAreaForSlot(slotName, container, view);
    return;
  }
  if (!force && view?.kind === "autoreply" && container.firstElementChild) {
    const arChat = getMergedAutoReplyChats().find((c) => c.sessionId === view.id);
    const nextStructKey = computeAutoReplyStructuralKey(arChat);
    if (nextStructKey && _arStructuralKeys[slotName] === nextStructKey && updateAutoReplyLiveAreaInPlace(container, arChat)) {
      state.slotKeys[slotName] = nextKey;
      return;
    }
  }
  if (typeof saveTimelineScrollState === "function") {
    saveTimelineScrollState(container, { slotName });
  }
  if (typeof clearTimelineScrollStabilizer === "function") {
    clearTimelineScrollStabilizer(container);
  }
  if (state.slotKeys[slotName] === "automations" && view?.kind !== "automations") {
    window.WorkbenchAutomationsPanel?.renderInto?.(null);
  }
  window.WorkbenchSelectionComment?.hidePopover?.();
  const isSameCollabChatDom =
    !force &&
    view?.kind === "chat" &&
    Boolean(container?._gcRenderMeta && container._gcRenderMeta.chatId === view.id && container.querySelector?.(".gc-column"));
  if (!isSameCollabChatDom) {
    window.WorkbenchVoiceInput?.stopIfInside?.(container);
  }
  state.slotKeys[slotName] = nextKey;
  state.liveRenderKeys[slotName] = "";
  _arStructuralKeys[slotName] = "";

  if (!view || view.kind === "new") {
    renderNewChatPane(container);
    return;
  }
  if (view.kind === "plugin") {
    mountPluginViewIntoHost(container, view.id);
    return;
  }
  if (view.kind === "inbox") {
    container.innerHTML = `
      <div class="chat-pane standalone-panel-pane" data-standalone-view="inbox">
        <header class="chat-topbar" data-window-drag-region>
          <div class="topbar-left">
            ${renderMobileNavBtnHtml()}
            ${renderSidebarExpandBtnHtml()}
            <span class="topbar-title" style="color:var(--text);font-weight:600;">待我处理中心</span>
          </div>
        </header>
        <div class="standalone-panel-body" data-inbox-panel-host></div>
      </div>`;
    const hostEl = container.querySelector("[data-inbox-panel-host]");
    window.WorkbenchInboxPanel?.renderInto?.(hostEl);
    return;
  }
  if (view.kind === "automations") {
    container.innerHTML = `
      <div class="chat-pane standalone-panel-pane" data-standalone-view="automations">
        <header class="chat-topbar" data-window-drag-region>
          <div class="topbar-left">
            ${renderMobileNavBtnHtml()}
            ${renderSidebarExpandBtnHtml()}
            <span class="topbar-title" style="color:var(--text);font-weight:600;">定时任务自动化</span>
          </div>
        </header>
        <div class="standalone-panel-body" data-automations-panel-host></div>
      </div>`;
    const hostEl = container.querySelector("[data-automations-panel-host]");
    window.WorkbenchAutomationsPanel?.renderInto?.(hostEl);
    return;
  }
  if (view.kind === "chat") {
    const chat = state.chats.find((c) => c.id === view.id);
    if (!chat) {
      const isSec = slotName === "secondary";
      container.innerHTML = `
        <div class="chat-pane">
          <header class="chat-topbar" data-window-drag-region>
            <div class="topbar-left">
              ${!isSec ? renderMobileNavBtnHtml() : ""}
              ${!isSec ? renderSidebarExpandBtnHtml() : ""}
            </div>
          </header>
          <div class="empty-state" style="margin:auto">该协作对话不存在或已被删除</div>
        </div>`;
      return;
    }
    if (chat._summary && typeof ensureChatHydrated === "function") {
      const hydrateErr = typeof _chatHydrateErrors !== "undefined" ? _chatHydrateErrors.get(chat.id) || "" : "";
      if (!hydrateErr) {
        void ensureChatHydrated(chat.id);
      }
      if (!Array.isArray(chat.timeline) || chat.timeline.length === 0) {
        const isSec = slotName === "secondary";
        container._gcRenderMeta = null;
        container.innerHTML = `
          <div class="chat-pane gc-pane" data-chat-pane-id="${esc(chat.id)}" data-chat-loading-skeleton="1">
            <header class="chat-topbar" data-window-drag-region>
              <div class="topbar-left">
                ${!isSec ? renderMobileNavBtnHtml() : ""}
                ${!isSec ? renderSidebarExpandBtnHtml() : ""}
                <span class="topbar-title" style="color:var(--text);font-weight:600;">${esc(chat.title || "协作对话")}</span>
              </div>
            </header>
            <div class="empty-state" style="margin:auto;display:flex;flex-direction:column;align-items:center;gap:10px;">
              ${
                hydrateErr
                  ? `<span style="color:var(--red-fg)">加载对话记录失败：${esc(hydrateErr)}</span>
                     <button type="button" class="btn btn-secondary btn-sm" data-retry-hydrate-chat="${esc(chat.id)}">重试加载</button>`
                  : `<span class="shimmer-text">正在加载对话记录...</span>`
              }
            </div>
          </div>`;
        if (hydrateErr) {
          container.querySelector("[data-retry-hydrate-chat]")?.addEventListener("click", () => {
            _chatHydrateErrors.delete(chat.id);
            renderWorkspace({ force: true });
            void ensureChatHydrated(chat.id, { force: true });
          });
        }
        return;
      }
    }
    renderCollabChatPane(container, chat, {
      slotName,
      isSecondary: slotName === "secondary",
    });
  } else if (view.kind === "autoreply") {
    const arChat = getMergedAutoReplyChats().find((c) => c.sessionId === view.id);
    _arStructuralKeys[slotName] = computeAutoReplyStructuralKey(arChat);
    renderAutoReplyPane(container, arChat, {
      slotName,
      isSecondary: slotName === "secondary",
    });
  }
}

function renderWorkspace({ force = false } = {}) {
  const ws = document.getElementById("workspaceMain");
  const primary = document.getElementById("primaryPane");
  const secondary = document.getElementById("secondaryPane");
  const pluginHost = document.getElementById("pluginViewHost");

  if (!isValidView(state.activeView)) {
    state.activeView = pickDefaultPrimaryView();
  }
  if (state.splitView && (state.activeView?.kind === "new" || state.activeView?.kind === "plugin" || isMobileViewport())) {
    state.splitView = false;
    state.secondaryView = null;
  }

  if (state.activeView?.kind === "plugin" && pluginHost) {
    if (typeof saveTimelineScrollState === "function") {
      saveTimelineScrollState(primary, { slotName: "primary" });
      saveTimelineScrollState(secondary, { slotName: "secondary" });
    }
    if (state.slotKeys.primary === "automations") {
      window.WorkbenchAutomationsPanel?.renderInto?.(null);
    }
    window.WorkbenchVoiceInput?.stopIfInside?.(primary);
    window.WorkbenchVoiceInput?.stopIfInside?.(secondary);
    state.splitView = false;
    state.secondaryView = null;
    ws.classList.remove("split-active");
    primary?.classList.add("hidden");
    secondary?.classList.add("hidden");
    pluginHost.classList.remove("hidden");
    state.slotKeys.secondary = "";
    state.liveRenderKeys.secondary = "";
    const nextPluginKey = computeViewRenderKey(state.activeView);
    if (force || state.slotKeys.primary !== nextPluginKey || !pluginHost.firstElementChild) {
      state.slotKeys.primary = nextPluginKey;
      state.liveRenderKeys.primary = "";
      mountPluginViewIntoHost(pluginHost, state.activeView.id);
    }
    if (state.openQueuePopover) closeQueuePopover();
    window.AgentWorkbench?.onWorkspaceRendered?.();
    ensureWorkbenchDragRegions();
    if (typeof reportActiveFocusToServer === "function") reportActiveFocusToServer();
    return;
  }

  if (pluginHost) {
    pluginHost.classList.add("hidden");
  }
  primary?.classList.remove("hidden");

  if (state.splitView) {
    const secView = pickFallbackSecondaryView(state.activeView);
    if (!secView || !state.activeView) {
      if (typeof saveTimelineScrollState === "function") {
        saveTimelineScrollState(secondary, { slotName: "secondary" });
      }
      window.WorkbenchVoiceInput?.stopIfInside?.(secondary);
      state.splitView = false;
      ws.classList.remove("split-active");
      secondary.classList.add("hidden");
      renderSlot("primary", primary, state.activeView, { force });
      window.WorkbenchVoiceInput?.stopIfDetached?.();
      window.AgentWorkbench?.onWorkspaceRendered?.();
      if (typeof reapplyPendingTimelineScroll === "function") {
        reapplyPendingTimelineScroll(primary);
      }
      ensureWorkbenchDragRegions();
      if (typeof reportActiveFocusToServer === "function") reportActiveFocusToServer();
      return;
    }
    state.secondaryView = secView;
    ws.classList.add("split-active");
    secondary.classList.remove("hidden");
    renderSlot("primary", primary, state.activeView, { force });
    renderSlot("secondary", secondary, secView, { force });
  } else {
    if (typeof saveTimelineScrollState === "function") {
      saveTimelineScrollState(secondary, { slotName: "secondary" });
    }
    window.WorkbenchVoiceInput?.stopIfInside?.(secondary);
    ws.classList.remove("split-active");
    secondary.classList.add("hidden");
    state.slotKeys.secondary = "";
    state.liveRenderKeys.secondary = "";
    renderSlot("primary", primary, state.activeView, { force });
  }
  window.WorkbenchVoiceInput?.stopIfDetached?.();
  if (state.openQueuePopover) {
    const visibleChatIds = new Set();
    if (state.activeView?.kind === "chat" && state.activeView.id) visibleChatIds.add(state.activeView.id);
    if (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id) {
      visibleChatIds.add(state.secondaryView.id);
    }
    if (!visibleChatIds.has(state.openQueuePopover.chatId)) {
      closeQueuePopover();
    }
  }
  window.AgentWorkbench?.onWorkspaceRendered?.();
  if (typeof reapplyPendingTimelineScroll === "function") {
    reapplyPendingTimelineScroll(primary);
    if (state.splitView) reapplyPendingTimelineScroll(secondary);
  }
  ensureWorkbenchDragRegions();
  if (typeof reportActiveFocusToServer === "function") reportActiveFocusToServer();
}

// ==================== In-Place Live WorkLog & Attached Composer Bar ====================

function isModeratorMemberLike(member) {
  if (!member || typeof member !== "object") return false;
  return !member.role || member.role === "moderator";
}

function getChatSubRoleMembers(chat) {
  const members = Array.isArray(chat?.members) ? chat.members : [];
  return sortMembersForDisplay(members.filter((m) => m && m.role && m.role !== "moderator"));
}

function getOwnerMessageTargets(chat, ev) {
  const mentions = Array.isArray(ev?.mentions) ? ev.mentions : [];
  if (!mentions.length) {
    return { hasModeratorMention: false, subTargets: [], onlySubTargets: false };
  }
  const memberById = new Map((chat?.members || []).map((m) => [m.id, m]));
  let hasModeratorMention = false;
  const subTargets = [];
  const seenSubIds = new Set();
  for (const ref of mentions) {
    if (!ref || typeof ref !== "object") continue;
    const mid = String(ref.memberId || "").trim();
    const live = mid ? memberById.get(mid) : null;
    const role = String(live?.role || ref.role || "").trim();
    if (!role || role === "moderator") {
      hasModeratorMention = true;
      continue;
    }
    const key = mid || String(ref.label || "").trim();
    if (key && !seenSubIds.has(key)) {
      seenSubIds.add(key);
      subTargets.push({ memberId: mid, role, label: String(live?.label || ref.label || "").trim() });
    }
  }
  return {
    hasModeratorMention,
    subTargets,
    onlySubTargets: subTargets.length > 0 && !hasModeratorMention,
  };
}

function classifySystemEventForSubRoles(chat, ev) {
  const empty = { showInMain: true, isSubRoleEvent: false, targetMemberIds: [] };
  if (!ev || ev.kind !== "system") return empty;
  const members = Array.isArray(chat?.members) ? chat.members : [];
  const memberById = new Map(members.map((m) => [m.id, m]));
  const subMembers = members.filter((m) => m && m.role && m.role !== "moderator");
  const modMembers = members.filter((m) => m && (!m.role || m.role === "moderator"));
  const meta = ev.meta && typeof ev.meta === "object" ? ev.meta : null;
  const evType = String(meta?.eventType || "").trim();

  const resolveIsSubMemberId = (id, roleHint = "") => {
    const cleanId = String(id || "").trim();
    const live = cleanId ? memberById.get(cleanId) : null;
    const role = String(live?.role || roleHint || "").trim();
    if (role === "moderator") return false;
    if (role && role !== "system") return true;
    return false;
  };

  if (Array.isArray(meta?.workers) && meta.workers.length > 0) {
    const subIds = [];
    let hasMod = false;
    for (const w of meta.workers) {
      if (!w || typeof w !== "object") continue;
      const wid = String(w.memberId || "").trim();
      const wRole = String(w.role || memberById.get(wid)?.role || "").trim();
      if (wRole === "moderator") {
        hasMod = true;
      } else {
        if (wid && !subIds.includes(wid)) subIds.push(wid);
      }
    }
    if (
      evType === "team_allocated" ||
      evType === "member_spawned" ||
      evType === "dispatch_batch_done" ||
      subIds.length > 0
    ) {
      return {
        showInMain: hasMod && evType !== "team_allocated" && evType !== "member_spawned" && evType !== "dispatch_batch_done",
        isSubRoleEvent: true,
        targetMemberIds: subIds,
      };
    }
  }

  if (
    evType === "member_spawned" ||
    evType === "team_allocated" ||
    evType === "member_retired" ||
    evType === "member_context_reset" ||
    evType === "zombie_busy_recovered" ||
    evType === "turn_verification_failed" ||
    evType === "collab_recovery_resume_fallback" ||
    evType === "collab_message_retry" ||
    evType === "context_compacted"
  ) {
    const metaMid = String(meta?.memberId || "").trim();
    const metaRole = String(meta?.role || "").trim();
    if (metaMid || metaRole) {
      if (resolveIsSubMemberId(metaMid, metaRole)) {
        return {
          showInMain: false,
          isSubRoleEvent: true,
          targetMemberIds: metaMid ? [metaMid] : [],
        };
      }
      if (evType !== "member_retired") return empty;
    }
    if (evType === "member_retired") {
      const removedIds = Array.isArray(meta?.removedMemberIds)
        ? meta.removedMemberIds.map((x) => String(x || "").trim()).filter(Boolean)
        : [];
      return { showInMain: false, isSubRoleEvent: true, targetMemberIds: removedIds };
    }
    if (evType === "member_spawned" || evType === "team_allocated") {
      return { showInMain: false, isSubRoleEvent: true, targetMemberIds: metaMid ? [metaMid] : [] };
    }
  }

  const senderRole = String(ev.sender?.role || "").trim();
  const senderMid = String(ev.sender?.memberId || "").trim();
  const senderLabel = String(ev.sender?.label || "").trim();
  if (senderRole && senderRole !== "system" && senderRole !== "moderator") {
    return {
      showInMain: false,
      isSubRoleEvent: true,
      targetMemberIds: senderMid ? [senderMid] : [],
    };
  }
  if (ev.sender?.roleTag === "MR 评审" && senderLabel) {
    const matched = subMembers.filter((m) => m.label === senderLabel).map((m) => m.id);
    return { showInMain: false, isSubRoleEvent: true, targetMemberIds: matched };
  }

  const text = String(ev.text || "").trim();
  if (text && !/^已创建协作对话/.test(text) && !/^已从对话/.test(text)) {
    const isGlobalSys =
      evType === "chat_rewound" ||
      evType === "chat_forked" ||
      evType === "collab_checkpoint_saved" ||
      evType === "collab_recovery_discarded" ||
      evType === "collab_recovery_started" ||
      evType === "browser_watch_triggered" ||
      evType === "browser_watch_timeout" ||
      senderLabel === "外部回发";
    if (!isGlobalSys) {
      const matchedSubIds = [];
      let matchedMod = false;
      const isSubScopedPrefix =
        senderLabel === "Worktree" ||
        senderLabel === "完工自检" ||
        senderLabel === "重试执行" ||
        senderLabel === "防卡死看门狗" ||
        /拉入「/.test(text) ||
        /已清空「/.test(text) ||
        /已打断「/.test(text) ||
        /已取消「/.test(text) ||
        /已移出「/.test(text) ||
        /已清理\s+\d+\s+个空闲动态角色/.test(text) ||
        /本轮已中止/.test(text);
      if (isSubScopedPrefix) {
        for (const m of subMembers) {
          if (!m.label) continue;
          if (
            text.includes(`「${m.label}」`) ||
            text.includes(`「@${m.label}」`) ||
            text.startsWith(`${m.label} 本轮已中止`)
          ) {
            if (!matchedSubIds.includes(m.id)) matchedSubIds.push(m.id);
          }
        }
        for (const m of modMembers) {
          if (!m.label) continue;
          if (
            text.includes(`「${m.label}」`) ||
            text.includes(`「@${m.label}」`) ||
            text.startsWith(`${m.label} 本轮已中止`)
          ) {
            matchedMod = true;
          }
        }
        if (matchedSubIds.length > 0 && !matchedMod) {
          return { showInMain: false, isSubRoleEvent: true, targetMemberIds: matchedSubIds };
        }
      }
    }
  }
  return empty;
}

function shouldShowInMainTimeline(chat, ev) {
  if (!ev || typeof ev !== "object") return false;
  if (ev.kind === "owner") {
    return !getOwnerMessageTargets(chat, ev).onlySubTargets;
  }
  if (ev.kind === "member") {
    const role = String(ev.sender?.role || "").trim();
    return !role || role === "moderator";
  }
  if (ev.kind === "system") {
    return classifySystemEventForSubRoles(chat, ev).showInMain;
  }
  return true;
}

function shouldShowInRoleDrawerTimeline(chat, ev, roleFilter = "") {
  if (!ev || typeof ev !== "object") return false;
  const targetId = String(roleFilter || "").trim();
  if (ev.kind === "member") {
    const role = String(ev.sender?.role || "").trim();
    if (!role || role === "moderator") return false;
    if (!targetId) return true;
    return String(ev.sender?.memberId || "") === targetId;
  }
  if (ev.kind === "owner") {
    const targets = getOwnerMessageTargets(chat, ev);
    if (!targets.subTargets.length) return false;
    if (!targetId) return true;
    return targets.subTargets.some((t) => t.memberId === targetId);
  }
  if (ev.kind === "system") {
    const cls = classifySystemEventForSubRoles(chat, ev);
    if (!cls.isSubRoleEvent) return false;
    if (!targetId) return true;
    return cls.targetMemberIds.includes(targetId);
  }
  return false;
}

function getRoleDrawerTimelineItems(chat, roleFilter = "") {
  const fullTimeline = Array.isArray(chat?.timeline) ? chat.timeline : [];
  return fullTimeline.filter((ev) => shouldShowInRoleDrawerTimeline(chat, ev, roleFilter));
}

function getRoleUnreadSet(chatId, { create = false } = {}) {
  if (!chatId || !state.chatRoleUnread) return null;
  let set = state.chatRoleUnread.get(chatId) || null;
  if (!set && create) {
    set = new Set();
    state.chatRoleUnread.set(chatId, set);
  }
  return set;
}

function getUnreadSubRoleIds(chat) {
  if (!chat?.id) return [];
  const raw = state.chatRoleUnread?.get?.(chat.id);
  if (!raw || raw.size === 0) return [];
  const subIds = new Set(getChatSubRoleMembers(chat).map((m) => m.id));
  const out = [];
  for (const mid of raw) {
    if (subIds.has(mid)) out.push(mid);
  }
  return out;
}

function clearRoleUnread(chatId, memberId = "") {
  const set = state.chatRoleUnread?.get?.(chatId);
  if (!set) return false;
  if (!memberId) {
    if (set.size === 0) return false;
    set.clear();
    return true;
  }
  return set.delete(memberId);
}

function markSubRoleUnreadIfHidden(chat, msg) {
  if (!chat?.id || !msg || msg.kind !== "member") return false;
  const role = String(msg.sender?.role || "").trim();
  const mid = String(msg.sender?.memberId || "").trim();
  if (!mid || !role || role === "moderator") return false;
  const visibleInDrawer =
    !state.splitView &&
    Boolean(window?.AgentWorkbench?.isViewingRoleMessages?.(chat.id, mid));
  if (visibleInDrawer) return false;
  const set = getRoleUnreadSet(chat.id, { create: true });
  if (!set) return false;
  const had = set.has(mid);
  set.add(mid);
  return !had;
}

function buildTopbarMembersPillState(chat) {
  const members = Array.isArray(chat?.members) ? chat.members : [];
  const subMembers = members.filter((m) => m && m.role && m.role !== "moderator");
  const busySubMembers = subMembers.filter((m) => Boolean(m.runtime?.busy || m.runtime?.inTurn));
  const allBusyCount = members.filter((m) => Boolean(m.runtime?.busy || m.runtime?.inTurn)).length;
  const interruptedSubCount = subMembers.filter(
    (m) => !(m.runtime?.busy || m.runtime?.inTurn) && m.status === "interrupted",
  ).length;
  const interruptedAllCount = members.filter(
    (m) => !(m.runtime?.busy || m.runtime?.inTurn) && m.status === "interrupted",
  ).length;
  const unreadIds = getUnreadSubRoleIds(chat);
  const subBusyCount = busySubMembers.length;
  const interruptedCount = subBusyCount > 0 ? 0 : interruptedSubCount || interruptedAllCount;

  const titleParts = [`查看角色消息与成员管理 (${members.length} 人`];
  if (subBusyCount > 0) {
    const activeLines = busySubMembers.slice(0, 3).map((m) => {
      const act = typeof normalizeLiveActivityText === "function"
        ? normalizeLiveActivityText(m.runtime?.lastActivity || "")
        : String(m.runtime?.lastActivity || "").trim();
      return act ? `${m.label}: ${act.slice(0, 40)}` : m.label;
    });
    const more = subBusyCount > 3 ? ` 等${subBusyCount}位` : "";
    titleParts.push(` · ${subBusyCount} 运行中: ${activeLines.join("；")}${more}`);
  } else if (allBusyCount > 0) {
    titleParts.push(` · 主管理运行中`);
  } else if (interruptedCount > 0) {
    titleParts.push(` · ${interruptedCount} 断点中断`);
  }
  if (unreadIds.length > 0) {
    const memberById = new Map(subMembers.map((m) => [m.id, m]));
    const unreadLabels = unreadIds.slice(0, 3).map((id) => memberById.get(id)?.label || id);
    titleParts.push(` · 有新消息: ${unreadLabels.join("、")}`);
  }
  titleParts.push(")");

  return {
    totalCount: members.length,
    subCount: subMembers.length,
    subBusyCount,
    allBusyCount,
    interruptedCount,
    unreadCount: unreadIds.length,
    title: titleParts.join(""),
  };
}

function syncTopbarMembersPill(container, chat) {
  if (!container || !chat) return;
  const info = buildTopbarMembersPillState(chat);
  const pill = container.querySelector(".gc-topbar-members-pill[data-toggle-members]");
  if (!pill) return;
  pill.title = info.title;
  const countTextEl = pill.querySelector(".gc-member-count-text");
  if (countTextEl) {
    const nextTxt = `${info.totalCount}人`;
    if (countTextEl.textContent !== nextTxt) countTextEl.textContent = nextTxt;
  }
  const busyDot = pill.querySelector("[data-topbar-busy-dot]");
  if (busyDot) busyDot.classList.toggle("hidden", info.subBusyCount === 0);
  const runCountEl = pill.querySelector("[data-topbar-running-count]");
  if (runCountEl) {
    runCountEl.classList.toggle("hidden", info.subBusyCount === 0);
    const nextRunTxt = info.subBusyCount > 0 ? `${info.subBusyCount}运行` : "";
    if (runCountEl.textContent !== nextRunTxt) runCountEl.textContent = nextRunTxt;
  }
  const intDot = pill.querySelector("[data-topbar-interrupted-dot]");
  if (intDot) intDot.classList.toggle("hidden", info.subBusyCount > 0 || info.interruptedCount === 0);
  const unreadDot = pill.querySelector("[data-topbar-unread-dot]");
  if (unreadDot) unreadDot.classList.toggle("hidden", info.unreadCount === 0);
  pill.classList.toggle("has-sub-running", info.subBusyCount > 0);
  pill.classList.toggle("has-sub-unread", info.unreadCount > 0);
}

function syncAllTopbarMembersPillsForChat(chatId) {
  if (!chatId) return;
  const chat = state.chats.find((c) => c.id === chatId);
  if (!chat) return;
  const panes = typeof getVisibleChatPanes === "function" ? getVisibleChatPanes(chatId) : [];
  for (const { container } of panes) {
    syncTopbarMembersPill(container, chat);
  }
}

function getSortedBusyMembers(chat, { activeFilter = "", onlyActiveBubble = false, onlyModerator = false } = {}) {
  const members = chat?.members || [];
  const indexed = [];
  for (let i = 0; i < members.length; i++) {
    const m = members[i];
    if (onlyModerator && !isModeratorMemberLike(m)) continue;
    const rt = m.runtime || {};
    if (onlyActiveBubble) {
      if (!rt.busy) continue;
      if (activeFilter && m.id !== activeFilter) continue;
    } else {
      if (!rt.busy && !(rt.pendingCount > 0) && !rt.depsWarming) continue;
    }
    indexed.push({ m, idx: i, startedAt: rt.startedAt || 0 });
  }
  // Chronological ascending by startedAt so earlier-started members appear above newly-started ones
  indexed.sort((a, b) => {
    const ta = a.startedAt || Number.MAX_SAFE_INTEGER;
    const tb = b.startedAt || Number.MAX_SAFE_INTEGER;
    if (ta !== tb) return ta - tb;
    return a.idx - b.idx;
  });
  return indexed.map((x) => x.m);
}

function getNormalizedPendingJobs(rt) {
  const raw = Array.isArray(rt?.pendingJobs) ? rt.pendingJobs : [];
  return raw.map((j, i) => ({
    id: j?.id ? String(j.id) : "",
    index: typeof j?.index === "number" && Number.isFinite(j.index) ? j.index : i,
    fromLabel: String(j?.fromLabel || "我"),
    snippet: String(j?.snippet || ""),
    queuedAt: Number(j?.queuedAt || 0),
    isAutoHandoff: Boolean(j?.isAutoHandoff),
  }));
}

function computePendingJobsSig(rt) {
  const count = Number(rt?.pendingCount || 0);
  const jobs = Array.isArray(rt?.pendingJobs) ? rt.pendingJobs : [];
  if (!jobs.length) return String(count);
  return `${count}:${jobs
    .map((j, i) => {
      const snip = String(j?.snippet || "");
      return `${j?.id ?? ""}@${typeof j?.index === "number" ? j.index : i}@${snip.length}@${snip.slice(0, 16)}@${j?.queuedAt || 0}`;
    })
    .join(";")}`;
}

function formatPendingJobsTooltip(rt) {
  const jobs = Array.isArray(rt?.pendingJobs) ? rt.pendingJobs : [];
  if (!jobs.length) return `当前排队 ${rt?.pendingCount || 0} 条消息`;
  return jobs
    .map((j, i) => `${i + 1}. [${j.fromLabel || "我"}] ${j.snippet || "..."}`)
    .join("\n");
}

async function performMemberQueueAction(chatId, memberId, { action, jobId = "", index, label = "" } = {}) {
  const payload = { action };
  const normalizedJobId = jobId != null ? String(jobId).trim() : "";
  if (normalizedJobId) {
    payload.jobId = normalizedJobId;
  } else if (typeof index === "number" && Number.isFinite(index)) {
    payload.index = index;
  }
  const res = await api(
    `/api/chats/${encodeURIComponent(chatId)}/members/${encodeURIComponent(memberId)}/queue-action`,
    {
      method: "POST",
      body: JSON.stringify(payload),
    },
  );
  if (res.chat) upsertChatInState(res.chat);
  const who = label ? `「${label}」` : "该角色";
  if (action === "run_now") {
    showToast(`已打断${who}当前轮次，立即执行该条排队消息`);
  } else if (action === "promote") {
    showToast(`已将该条消息置顶到${who}队首`);
  } else if (action === "remove") {
    showToast(`已取消${who}的 1 条排队消息`);
  } else if (action === "clear") {
    const n = Number(res.clearedCount || 0);
    showToast(n > 0 ? `已清空${who}的 ${n} 条排队消息` : `已清空${who}的全部排队消息`);
  }
  return res;
}

function syncQueuePillActiveState(rootEl = document) {
  if (!rootEl) return;
  const open = state.openQueuePopover;
  rootEl.querySelectorAll("[data-open-queue-popover]").forEach((btn) => {
    const mid = btn.getAttribute("data-open-queue-popover") || "";
    const cid = btn.getAttribute("data-queue-chat-id") || "";
    const isOpen = Boolean(open && open.memberId === mid && (!cid || open.chatId === cid));
    btn.classList.toggle("is-open", isOpen);
    btn.setAttribute("aria-expanded", isOpen ? "true" : "false");
  });
}

function closeQueuePopover({ exceptContainer = null, keepState = false } = {}) {
  if (!keepState) state.openQueuePopover = null;
  document.querySelectorAll("[data-queue-popover]").forEach((pop) => {
    if (exceptContainer && exceptContainer.contains(pop)) return;
    pop.classList.add("hidden");
    pop.classList.remove("is-busy");
    pop.innerHTML = "";
    delete pop.dataset.queueSig;
    delete pop.dataset.chatId;
    delete pop.dataset.actionInFlight;
  });
  syncQueuePillActiveState(document);
}

function renderQueuePopoverHtml(member) {
  const rt = member?.runtime || {};
  const jobs = getNormalizedPendingJobs(rt);
  const totalCount = Math.max(Number(rt.pendingCount || 0), jobs.length);
  const isRunning = Boolean(rt.busy || rt.inTurn);

  const itemsHtml = jobs.length
    ? jobs
        .map((job, i) => {
          const displayIdx = job.index >= 0 ? job.index : i;
          const timeText = job.queuedAt ? fmtShortAgo(job.queuedAt) : "";
          const canPromote = displayIdx > 0;
          return `
            <div class="gc-queue-item">
              <div class="gc-queue-item-meta">
                <span class="gc-queue-item-idx mono">#${displayIdx + 1}</span>
                <span class="gc-queue-item-from" title="${esc(job.fromLabel)}">${esc(job.fromLabel)}</span>
                ${job.isAutoHandoff ? '<span class="gc-queue-item-badge">交接</span>' : ""}
                ${timeText ? `<span class="gc-queue-item-time" data-queue-time="${job.queuedAt}">${esc(timeText)}</span>` : ""}
              </div>
              <div class="gc-queue-item-body" title="${esc(job.snippet)}">${esc(job.snippet || "（无消息内容）")}</div>
              <div class="gc-queue-item-actions">
                ${
                  isRunning
                    ? `<button type="button" class="gc-queue-act-btn is-primary" data-queue-action="run_now" data-job-id="${esc(job.id)}" data-job-index="${displayIdx}" title="打断当前轮次并立即执行该条消息">立即执行</button>`
                    : ""
                }
                ${
                  canPromote
                    ? `<button type="button" class="gc-queue-act-btn" data-queue-action="promote" data-job-id="${esc(job.id)}" data-job-index="${displayIdx}" title="移至队首优先执行">置顶</button>`
                    : ""
                }
                <button type="button" class="gc-queue-act-btn is-danger" data-queue-action="remove" data-job-id="${esc(job.id)}" data-job-index="${displayIdx}" title="移除此条排队消息">取消</button>
              </div>
            </div>`;
        })
        .join("")
    : `<div class="gc-queue-pop-empty">当前有 ${totalCount} 条排队消息等待执行</div>`;

  const overflowHintHtml =
    totalCount > jobs.length && jobs.length > 0
      ? `<div class="gc-queue-pop-foot">已展示前 ${jobs.length} 条，共 ${totalCount} 条排队消息</div>`
      : "";

  return `
    <div class="gc-queue-pop-head">
      <div class="gc-queue-pop-head-left">
        <span class="gc-queue-pop-who gc-role-${esc(member.role || "custom")}">${esc(member.label || "成员")}</span>
        <span class="gc-queue-pop-title">排队消息 (${totalCount})</span>
      </div>
      ${
        totalCount > 1 || (totalCount === 1 && !jobs.length)
          ? `<button type="button" class="gc-queue-clear-btn" data-queue-action="clear" title="清空全部排队消息">${totalCount > 1 ? "清空全部" : "取消"}</button>`
          : ""
      }
    </div>
    <div class="gc-queue-pop-list">
      ${itemsHtml}
      ${overflowHintHtml}
    </div>`;
}

function bindQueuePopoverElement(popover) {
  if (!popover || popover.dataset.boundQueueActions === "1") return;
  popover.dataset.boundQueueActions = "1";
  popover.addEventListener("click", async (ev) => {
    ev.stopPropagation();
    const btn = ev.target instanceof Element ? ev.target.closest("[data-queue-action]") : null;
    if (!btn || btn.disabled) return;
    if (popover.dataset.actionInFlight === "1") return;
    const open = state.openQueuePopover;
    const boundChatId = popover.dataset.chatId || "";
    const action = btn.getAttribute("data-queue-action") || "";
    if (!action || !open || (boundChatId && open.chatId !== boundChatId)) return;

    const latestChat = state.chats.find((c) => c.id === open.chatId);
    const member = (latestChat?.members || []).find((m) => m.id === open.memberId);
    const jobId = btn.getAttribute("data-job-id") || "";
    const rawIdx = btn.getAttribute("data-job-index");
    const parsedIdx = rawIdx !== null && rawIdx !== "" ? Number(rawIdx) : NaN;
    const index = Number.isFinite(parsedIdx) ? parsedIdx : undefined;

    popover.dataset.actionInFlight = "1";
    popover.classList.add("is-busy");
    popover.querySelectorAll("button").forEach((b) => {
      b.disabled = true;
    });
    btn.classList.add("is-loading");
    try {
      await performMemberQueueAction(open.chatId, open.memberId, {
        action,
        jobId,
        index,
        label: member?.label || "",
      });
    } catch (err) {
      showToast(`队列操作失败: ${err.message}`, true);
    } finally {
      if (popover.isConnected) {
        delete popover.dataset.actionInFlight;
        popover.classList.remove("is-busy");
        popover.querySelectorAll("button").forEach((b) => {
          b.disabled = false;
          b.classList.remove("is-loading");
        });
      }
    }
  });
}

function syncQueuePopoverForContainer(container, chat, { force = false } = {}) {
  if (!container || !chat) return;
  const popover = container.querySelector("[data-queue-popover]");
  if (!popover) return;
  const open = state.openQueuePopover;
  if (!open || open.chatId !== chat.id) {
    if (!popover.classList.contains("hidden") || popover.innerHTML) {
      popover.classList.add("hidden");
      popover.classList.remove("is-busy");
      popover.innerHTML = "";
      delete popover.dataset.queueSig;
      delete popover.dataset.chatId;
      delete popover.dataset.actionInFlight;
    }
    return;
  }

  const member = (chat.members || []).find((m) => m.id === open.memberId);
  const rt = member?.runtime || {};
  const jobs = getNormalizedPendingJobs(rt);
  const pendingCount = Number(rt.pendingCount || 0);
  if (!member || (pendingCount <= 0 && jobs.length === 0)) {
    closeQueuePopover();
    return;
  }

  bindQueuePopoverElement(popover);
  const isRunning = Boolean(rt.busy || rt.inTurn);
  const popSig = `${chat.id}|${member.id}|${member.role || ""}|${member.label || ""}|${isRunning ? 1 : 0}|${computePendingJobsSig(rt)}`;
  popover.dataset.chatId = chat.id;
  if (!force && !popover.classList.contains("hidden") && popover.dataset.queueSig === popSig) {
    popover.querySelectorAll("[data-queue-time]").forEach((el) => {
      const ts = Number(el.getAttribute("data-queue-time") || 0);
      if (ts > 0) {
        const nextText = fmtShortAgo(ts);
        if (el.textContent !== nextText) el.textContent = nextText;
      }
    });
    return;
  }

  popover.dataset.queueSig = popSig;
  popover.innerHTML = renderQueuePopoverHtml(member);
  popover.classList.remove("hidden");
  syncQueuePillActiveState(container);
}

function toggleQueuePopover(container, chat, memberId) {
  if (!container || !chat || !memberId) return;
  const open = state.openQueuePopover;
  if (open && open.chatId === chat.id && open.memberId === memberId) {
    closeQueuePopover();
    return;
  }
  state.chatComposerCtrls.get(chat.id)?.t3Ctrl?.closePopovers?.();
  container.querySelectorAll("[data-t3-popover]:not(.hidden), [data-slash-popover]:not(.hidden)").forEach((p) => {
    p.classList.add("hidden");
    p.classList.remove("is-model-popover", "is-ws-picker-popover", "is-flip-up", "is-flip-down");
    p.innerHTML = "";
  });
  container.querySelectorAll("[data-t3-ws-cwd-btn].is-open").forEach((btn) => {
    btn.classList.remove("is-open");
    btn.setAttribute("aria-expanded", "false");
  });
  state.openQueuePopover = { chatId: chat.id, memberId };
  closeQueuePopover({ exceptContainer: container, keepState: true });
  syncQueuePopoverForContainer(container, chat, { force: true });
  syncQueuePillActiveState(document);
}

function bindQueuePopoverTriggers(rootEl, container, chat) {
  if (!rootEl || !container || !chat) return;
  rootEl.querySelectorAll("[data-open-queue-popover]").forEach((btn) => {
    if (btn.dataset.boundQueuePop === "1") return;
    btn.dataset.boundQueuePop = "1";
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const memberId = btn.getAttribute("data-open-queue-popover") || "";
      if (!memberId) return;
      const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
      toggleQueuePopover(container, latestChat, memberId);
    });
  });
}

async function performMemberAbort(chatId, memberId, { clearQueue = true, reason = "已人工打断本轮执行", label = "" } = {}) {
  const res = await api(`/api/chats/${encodeURIComponent(chatId)}/members/${encodeURIComponent(memberId)}/abort`, {
    method: "POST",
    body: JSON.stringify({ clearQueue, reason }),
  });
  if (res.chat) upsertChatInState(res.chat);
  const who = label ? `「${label}」` : "该角色";
  if (!clearQueue) {
    showToast(`已打断${who}当前轮次，立即切入下一条排队消息`);
  } else if (res.clearedCount > 0) {
    showToast(`已人工打断${who}并清空 ${res.clearedCount} 条排队`);
  } else {
    showToast(`已人工打断${who}当前轮次`);
  }
  return res;
}

async function performClearMemberQueue(chatId, memberId, label = "") {
  const res = await api(`/api/chats/${encodeURIComponent(chatId)}/members/${encodeURIComponent(memberId)}/clear-queue`, {
    method: "POST",
    body: "{}",
  });
  if (res.chat) upsertChatInState(res.chat);
  const who = label ? `「${label}」` : "该角色";
  showToast(res.clearedCount > 0 ? `已取消${who}的 ${res.clearedCount} 条排队消息` : `${who}当前无排队消息`);
  return res;
}

function bindMemberInterruptButtons(rootEl, chat) {
  if (!rootEl || !chat) return;
  const labelOf = (mid) => (chat.members || []).find((m) => m.id === mid)?.label || "";

  rootEl.querySelectorAll("[data-abort-member]").forEach((btn) => {
    if (btn.dataset.boundInt) return;
    btn.dataset.boundInt = "1";
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const mid = btn.getAttribute("data-abort-member");
      const clearQueue = btn.getAttribute("data-clear-queue") !== "0";
      btn.disabled = true;
      try {
        await performMemberAbort(chat.id, mid, {
          clearQueue,
          reason: clearQueue ? "已人工打断并清空排队" : "已人工打断当前轮次",
          label: labelOf(mid),
        });
      } catch (err) {
        showToast(`打断失败: ${err.message}`, true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  rootEl.querySelectorAll("[data-interrupt-next-member]").forEach((btn) => {
    if (btn.dataset.boundInt) return;
    btn.dataset.boundInt = "1";
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const mid = btn.getAttribute("data-interrupt-next-member");
      btn.disabled = true;
      try {
        await performMemberAbort(chat.id, mid, {
          clearQueue: false,
          reason: "人工打断当前轮次，立即切入下一条排队消息",
          label: labelOf(mid),
        });
      } catch (err) {
        showToast(`切入排队失败: ${err.message}`, true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  rootEl.querySelectorAll("[data-clear-queue-member]").forEach((btn) => {
    if (btn.dataset.boundInt) return;
    btn.dataset.boundInt = "1";
    btn.addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const mid = btn.getAttribute("data-clear-queue-member");
      btn.disabled = true;
      try {
        await performClearMemberQueue(chat.id, mid, labelOf(mid));
      } catch (err) {
        showToast(`清空排队失败: ${err.message}`, true);
      } finally {
        btn.disabled = false;
      }
    });
  });
}

// ==================== Member Progress & Completion Verification Helpers ====================

function normalizeMemberProgress(member) {
  const raw = member?.runtime?.progress;
  if (!raw || typeof raw !== "object") return null;
  const pct =
    typeof raw.percent === "number" && Number.isFinite(raw.percent)
      ? Math.max(0, Math.min(100, Math.round(raw.percent)))
      : null;
  const status = String(raw.status || (member?.runtime?.busy ? "running" : "idle")).trim() || "idle";
  const currentStepIndex = Math.max(0, Math.floor(Number(raw.currentStepIndex) || 0));
  const totalSteps = Math.max(0, Math.floor(Number(raw.totalSteps) || 0));
  const completedSteps = Math.max(0, Math.floor(Number(raw.completedSteps) || 0));
  const remainingSteps = Math.max(0, Math.floor(Number(raw.remainingSteps) || 0));
  const remainingAfterCurrent =
    typeof raw.remainingAfterCurrent === "number" && Number.isFinite(raw.remainingAfterCurrent)
      ? Math.max(0, Math.floor(raw.remainingAfterCurrent))
      : totalSteps > 0 && currentStepIndex > 0
        ? Math.max(0, totalSteps - currentStepIndex)
        : Math.max(0, remainingSteps - (status === "running" ? 1 : 0));
  const steps = Array.isArray(raw.steps)
    ? raw.steps
        .filter((s) => s && typeof s === "object" && String(s.title || "").trim())
        .map((s) => {
          const st = String(s.status || "pending").trim();
          return {
            title: String(s.title || "").trim(),
            status: st === "in_progress" ? "active" : st,
          };
        })
    : [];
  const source = String(raw.source || "idle");
  return {
    percent: source === "activity" && steps.length === 0 ? null : pct,
    source,
    status,
    currentStepIndex,
    totalSteps,
    completedSteps,
    remainingSteps,
    remainingAfterCurrent,
    currentStepTitle: String(raw.currentStepTitle || "").trim(),
    currentDetail: String(raw.currentDetail || "").trim(),
    remainingSummary: String(raw.remainingSummary || "").trim(),
    steps,
    updatedAt: Number(raw.updatedAt) || 0,
  };
}

function isActivityOnlyProgress(prog) {
  if (!prog) return false;
  return prog.source === "activity" || (prog.steps.length === 0 && prog.totalSteps === 0 && prog.percent === null);
}

function normalizeMemberVerification(member) {
  const raw = member?.runtime?.verification;
  if (!raw || typeof raw !== "object") return null;
  const status = String(raw.status || "idle").trim() || "idle";
  const attempts = Math.max(0, Math.floor(Number(raw.attempts) || 0));
  const maxAttempts = Math.max(1, Math.floor(Number(raw.maxAttempts) || 2));
  const summary = String(raw.summary || "").trim();
  const issues = Array.isArray(raw.issues)
    ? raw.issues.map((x) => String(x || "").trim()).filter(Boolean)
    : [];
  return {
    status,
    attempts,
    maxAttempts,
    summary,
    issues,
    checkedAt: Number(raw.checkedAt) || 0,
  };
}

function computeMemberProgressSig(member) {
  const p = normalizeMemberProgress(member);
  const v = normalizeMemberVerification(member);
  const pSig = p
    ? `${p.source}:${p.percent ?? ""}:${p.status}:${p.currentStepIndex}/${p.totalSteps}:${p.remainingAfterCurrent}:${p.currentStepTitle}:${p.currentDetail}:${p.remainingSummary}:${p.steps.map((s) => `${s.status[0] || "p"}${s.title}`).join(";")}:${p.updatedAt}`
    : "";
  const vSig = v
    ? `${v.status}:${v.attempts}/${v.maxAttempts}:${v.summary}:${v.issues.length}:${v.checkedAt}`
    : "";
  return `${pSig}~${vSig}`;
}

function getProgressToneClass(prog, ver, member) {
  if (ver?.status === "failed" || prog?.status === "error" || member?.status === "error" || member?.status === "failed") {
    return "is-error";
  }
  if (
    member?.status === "interrupted" ||
    ver?.status === "retrying" ||
    prog?.status === "aborted" ||
    prog?.status === "queued"
  ) {
    return "is-amber";
  }
  if (prog?.status === "done") return "is-done";
  if (prog?.status === "running" || member?.runtime?.busy) return "is-running";
  return "is-idle";
}

function formatMemberStepHeadline(prog, { compact = false } = {}) {
  if (!prog) return "";
  if (prog.status === "idle" && prog.totalSteps === 0 && prog.steps.length === 0) {
    return "";
  }
  if (isActivityOnlyProgress(prog)) {
    if (prog.status === "done") return "已完成";
    if (prog.status === "queued") return prog.currentDetail || "排队等待处理";
    if (prog.status === "aborted") return prog.currentDetail || "已中止";
    if (prog.status === "error") return prog.currentDetail || "执行失败";
    const norm = typeof normalizeLiveActivityText === "function" ? normalizeLiveActivityText(prog.currentDetail) : prog.currentDetail;
    return norm || prog.currentDetail || "";
  }
  if (prog.status === "done") {
    if (prog.totalSteps > 0) {
      return compact ? `${prog.totalSteps}/${prog.totalSteps} 已完成` : `已完成全部 ${prog.totalSteps} 步`;
    }
    return "已完成";
  }
  if (prog.totalSteps > 0 && prog.currentStepIndex > 0) {
    const prefix = compact
      ? `${prog.currentStepIndex}/${prog.totalSteps}`
      : `第 ${prog.currentStepIndex}/${prog.totalSteps} 步`;
    return prog.currentStepTitle ? `${prefix}${compact ? " " : " · "}${prog.currentStepTitle}` : prefix;
  }
  return prog.currentStepTitle || prog.currentDetail || "";
}

function formatCompactRemainingHint(prog) {
  if (!prog) return "";
  if (isActivityOnlyProgress(prog)) {
    if (prog.status === "done") return "已完成";
    if (prog.status === "queued") return prog.currentDetail || "排队中";
    if (prog.status === "running") return "";
    return formatMemberStepHeadline(prog, { compact: true });
  }
  const head = formatMemberStepHeadline(prog, { compact: true });
  if (prog.status === "done") return head || "已完成";
  let tail = "";
  if (prog.remainingAfterCurrent > 0) {
    tail = `剩${prog.remainingAfterCurrent}步`;
  } else if (prog.totalSteps > 0 && prog.currentStepIndex >= prog.totalSteps && prog.status === "running") {
    tail = "最后一步";
  } else if (prog.remainingSummary && prog.remainingSummary !== head) {
    tail = prog.remainingSummary;
  }
  return [head, tail].filter(Boolean).join(" · ");
}

function formatVerificationTooltip(ver) {
  if (!ver || ver.status === "idle") return "";
  const labels = {
    checking: "完工自检核验中",
    passed: "完工自检已核验通过",
    retrying: `完工自检未达预期，自动续跑 (${ver.attempts || 1}/${ver.maxAttempts})`,
    failed: "完工自检未通过，需要介入确认",
  };
  const lines = [labels[ver.status] || `核验状态: ${ver.status}`];
  if (ver.summary) lines.push(ver.summary);
  if (ver.issues.length) {
    for (const iss of ver.issues) lines.push(`• ${iss}`);
  }
  return lines.join("\n");
}

function renderVerificationBadgeHtml(ver, { compact = false } = {}) {
  if (!ver || ver.status === "idle") return "";
  const tip = formatVerificationTooltip(ver);
  if (ver.status === "checking") {
    return `<span class="gc-verify-badge is-checking" title="${esc(tip)}">核验中</span>`;
  }
  if (ver.status === "passed") {
    return `<span class="gc-verify-badge is-passed" title="${esc(tip)}">✓ 已核验</span>`;
  }
  if (ver.status === "retrying") {
    const label = compact
      ? `↻ 自检 ${ver.attempts || 1}/${ver.maxAttempts}`
      : `↻ 自检续跑 ${ver.attempts || 1}/${ver.maxAttempts}`;
    return `<span class="gc-verify-badge is-retrying" title="${esc(tip)}">${esc(label)}</span>`;
  }
  if (ver.status === "failed") {
    return `<span class="gc-verify-badge is-failed" title="${esc(tip)}">⚠ 需介入</span>`;
  }
  return "";
}

function renderStepsChecklistHtml(steps) {
  if (!Array.isArray(steps) || !steps.length) return "";
  return `<ul class="gc-steps-list">${steps
    .map((s) => {
      const st = ["done", "active", "pending", "skipped", "failed"].includes(s.status) ? s.status : "pending";
      const mark =
        st === "done"
          ? "✓"
          : st === "active"
            ? '<span class="gc-step-dot"></span>'
            : st === "failed"
              ? "✕"
              : st === "skipped"
                ? "—"
                : '<span class="gc-step-ring"></span>';
      return `<li class="gc-step-item is-${st}"><span class="gc-step-mark" aria-hidden="true">${mark}</span><span class="gc-step-title">${esc(s.title)}</span></li>`;
    })
    .join("")}</ul>`;
}

function renderLiveProgressBlockHtml(chat, m) {
  const prog = normalizeMemberProgress(m);
  const ver = normalizeMemberVerification(m);
  const hasActiveVer = Boolean(ver && ver.status !== "idle");
  if (!prog && !hasActiveVer) return "";

  const stepKey = `${chat.id}:${m.id}`;
  const hasSteps = Boolean(prog && prog.steps.length > 0);
  const targetPct = prog && prog.percent !== null ? prog.percent : null;
  if ((!prog || prog.source === "idle" || (!hasSteps && targetPct === null)) && !hasActiveVer) {
    return "";
  }
  const stepsExpanded = hasSteps && !state.liveStepsCollapsed?.has(stepKey);
  if (targetPct !== null) state.liveLastPercent.set(stepKey, targetPct);
  const headline = formatMemberStepHeadline(prog) || (hasActiveVer ? (ver.status === "retrying" ? "自检未达预期，自动续跑中" : ver.status === "checking" ? "正在核验执行结果" : ver.summary || "处理中") : "处理中");
  const hasRatio = Boolean(prog && prog.totalSteps > 0 && prog.currentStepIndex > 0 && prog.status !== "done");
  const pctParts = [];
  if (hasRatio) pctParts.push(`${prog.currentStepIndex}/${prog.totalSteps}`);
  if (targetPct !== null) pctParts.push(`${targetPct}%`);
  const pctLabel = pctParts.join(" · ");
  const stepTitle = hasRatio ? prog.currentStepTitle || prog.currentDetail || "处理中" : headline;
  const remText = prog?.remainingSummary && prog.remainingSummary !== headline && prog.remainingSummary !== stepTitle ? prog.remainingSummary : "";
  const showVerNote = Boolean(
    ver &&
      (ver.status === "retrying" || ver.status === "checking" || ver.status === "failed") &&
      ver.summary &&
      ver.summary !== headline &&
      ver.summary !== remText,
  );

  const summaryContent = `
    ${pctLabel ? `<span class="gc-prog-pct">${esc(pctLabel)}</span>` : ""}
    <span class="gc-live-prog-step" title="${esc(headline)}">${esc(stepTitle)}</span>
    ${remText ? `<span class="gc-live-prog-rem" title="${esc(remText)}">${esc(remText)}</span>` : ""}
    ${hasSteps ? `<span class="gc-live-prog-chev ${stepsExpanded ? "is-open" : ""}" aria-hidden="true">${SVG.chevronDown}</span>` : ""}`;

  return `
    <div class="gc-live-progress" data-live-progress="${esc(stepKey)}">
      <div class="gc-live-prog-inner">
        <div class="gc-live-prog-row">
          ${
            hasSteps
              ? `<button type="button" class="gc-live-prog-summary is-toggleable" data-toggle-live-steps="${esc(stepKey)}" aria-expanded="${stepsExpanded ? "true" : "false"}" title="点击展开或收起步骤清单 (${prog.completedSteps}/${prog.totalSteps || prog.steps.length})">${summaryContent}</button>`
              : `<div class="gc-live-prog-summary">${summaryContent}</div>`
          }
          ${renderVerificationBadgeHtml(ver, { compact: true })}
        </div>
        ${
          showVerNote
            ? `<div class="gc-live-verify-note is-${esc(ver.status)}">${esc(ver.summary)}</div>`
            : ""
        }
        ${
          hasSteps
            ? `<div class="gc-steps-panel ${stepsExpanded ? "" : "hidden"}" data-live-steps-panel="${esc(stepKey)}">
                 ${renderStepsChecklistHtml(prog.steps)}
               </div>`
            : ""
        }
      </div>
    </div>`;
}

function bindLiveProgressInteractions(rootEl) {
  if (!rootEl) return;
  rootEl.querySelectorAll("[data-toggle-live-steps]").forEach((btn) => {
    if (btn.dataset.boundLiveSteps) return;
    btn.dataset.boundLiveSteps = "1";
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const key = btn.getAttribute("data-toggle-live-steps");
      if (!key) return;
      const collapsedSet = state.liveStepsCollapsed || (state.liveStepsCollapsed = new Set());
      const willOpen = collapsedSet.has(key);
      if (willOpen) collapsedSet.delete(key);
      else collapsedSet.add(key);
      btn.setAttribute("aria-expanded", willOpen ? "true" : "false");
      btn.querySelector(".gc-live-prog-chev")?.classList.toggle("is-open", willOpen);
      const panel = btn.closest("[data-live-progress]")?.querySelector("[data-live-steps-panel]");
      panel?.classList.toggle("hidden", !willOpen);
    });
  });

  const fills = [...rootEl.querySelectorAll("[data-prog-fill-key]")];
  if (fills.length) {
    requestAnimationFrame(() => {
      for (const fill of fills) {
        const key = fill.getAttribute("data-prog-fill-key");
        const target = Number(fill.getAttribute("data-target-pct"));
        if (!key || !Number.isFinite(target)) continue;
        fill.style.width = `${target}%`;
        state.liveLastPercent.set(key, target);
      }
    });
  }
}

function renderMemberDrawerProgressHtml(chat, m) {
  const rt = m.runtime || {};
  const busy = Boolean(rt.busy || rt.inTurn);
  const prog = normalizeMemberProgress(m);
  const ver = normalizeMemberVerification(m);
  const rec = normalizeChatRecovery(chat);
  const recMember = rec?.members?.find((rm) => rm.memberId === m.id) || null;
  const hasActiveVer = Boolean(ver && ver.status !== "idle");
  const isInterrupted = !busy && m.status === "interrupted";
  const isQueued = !busy && !isInterrupted && (prog?.status === "queued" || (rt.pendingCount || 0) > 0);
  const isDone = !busy && !isInterrupted && prog?.status === "done";
  const isErrOrAbort =
    !busy && !isInterrupted && (prog?.status === "error" || prog?.status === "aborted" || m.status === "error" || m.status === "failed");
  const isIdle = !busy && !isInterrupted && !isDone && !isErrOrAbort && !isQueued && !hasActiveVer && (!prog || prog.status === "idle");

  if (isIdle && (!prog || !prog.steps.length)) {
    return `
      <div class="gc-drawer-progress is-idle">
        <div class="gc-drawer-prog-head">
          <span class="gc-drawer-prog-label">待命</span>
        </div>
      </div>`;
  }

  const tone = getProgressToneClass(prog, ver, m);
  const activityOnly = isActivityOnlyProgress(prog);
  const pct =
    prog && prog.percent !== null
      ? prog.percent
      : isDone && !activityOnly && (prog?.totalSteps > 0 || prog?.steps?.length > 0)
        ? 100
        : null;

  let label = "";
  if (busy) {
    if (activityOnly) {
      const wl = Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [];
      const fallbackAct = rt.lastActivity || prog?.currentDetail || "";
      label =
        (wl.length && typeof formatLiveWorkLogSummary === "function"
          ? formatLiveWorkLogSummary(wl, { fallbackActivity: fallbackAct })
          : "") ||
        (typeof normalizeLiveActivityText === "function" ? normalizeLiveActivityText(fallbackAct) : fallbackAct) ||
        "正在思考…";
    } else {
      label = formatMemberStepHeadline(prog) || rt.lastActivity || "执行中...";
    }
  } else if (isInterrupted) {
    const stepPart = formatMemberStepHeadline(prog) || recMember?.lastActivity || recMember?.taskSnippet || "";
    label = stepPart ? `断点中断 · ${stepPart}` : "断点中断 · 等待恢复";
  } else if (isDone) {
    label = prog?.totalSteps > 0 ? `已完成 · 共 ${prog.totalSteps} 步` : "已完成";
  } else if (isErrOrAbort) {
    const prefix = prog?.status === "aborted" ? "已中止" : "执行异常";
    if (activityOnly) {
      const detail =
        prog?.currentDetail &&
        prog.currentDetail !== prefix &&
        prog.currentDetail !== "已中止" &&
        prog.currentDetail !== "执行失败"
          ? prog.currentDetail
          : "";
      label = detail ? `${prefix} · ${detail}` : prefix;
    } else {
      const stepPart = formatMemberStepHeadline(prog);
      label = stepPart ? `${prefix} · 停在${stepPart}` : prefix;
    }
  } else if (isQueued) {
    label = `排队等待中${rt.pendingCount > 0 ? ` (${rt.pendingCount})` : ""}`;
  } else {
    label = formatMemberStepHeadline(prog) || "待命";
  }

  const queuedHintCount = recMember?.queuedCount || rt.pendingCount || 0;
  const remText =
    prog?.remainingSummary && prog.remainingSummary !== label && (busy || isInterrupted || isErrOrAbort || ver?.status === "retrying")
      ? prog.remainingSummary
      : isInterrupted && queuedHintCount > 0
        ? `中断时保留 ${queuedHintCount} 条排队消息，恢复后自动续跑`
        : "";
  const stepKey = `${chat.id}:${m.id}`;
  const hasSteps = Boolean(prog && prog.steps.length > 0);
  const stepsExpanded = hasSteps && state.drawerStepsExpanded.has(stepKey);
  const doneSteps = hasSteps ? prog.steps.filter((s) => s.status === "done").length : 0;
  const showVerifyBox = Boolean(
    ver && (ver.status === "failed" || ver.status === "retrying" || (ver.status === "checking" && ver.summary) || ver.issues.length > 0),
  );

  return `
    <div class="gc-drawer-progress${isInterrupted ? " is-interrupted" : ""}">
      <div class="gc-drawer-prog-head">
        <span class="gc-drawer-prog-label" title="${esc(label)}">${esc(label)}</span>
        <div class="gc-drawer-prog-right">
          ${pct !== null ? `<span class="gc-prog-pct">${pct}%</span>` : ""}
          ${renderVerificationBadgeHtml(ver, { compact: true })}
        </div>
      </div>
      ${
        pct !== null
          ? `<div class="gc-prog-track" role="progressbar" aria-valuenow="${pct}" aria-valuemin="0" aria-valuemax="100">
               <div class="gc-prog-fill ${tone}" style="width:${pct}%"></div>
             </div>`
          : ""
      }
      ${remText ? `<div class="gc-drawer-prog-rem">${esc(remText)}</div>` : ""}
      ${
        hasSteps
          ? `<button type="button" class="gc-drawer-steps-toggle" data-toggle-drawer-steps="${esc(stepKey)}" aria-expanded="${stepsExpanded ? "true" : "false"}">
               <span>步骤清单 (${doneSteps}/${prog.steps.length})</span>
               <span class="gc-live-prog-chev ${stepsExpanded ? "is-open" : ""}" aria-hidden="true">${SVG.chevronDown}</span>
             </button>
             <div class="gc-steps-panel ${stepsExpanded ? "" : "hidden"}" data-drawer-steps-panel="${esc(stepKey)}">
               ${renderStepsChecklistHtml(prog.steps)}
             </div>`
          : ""
      }
      ${
        showVerifyBox
          ? `<div class="gc-drawer-verify-box is-${esc(ver.status)}">
               ${ver.summary ? `<div>${esc(ver.summary)}</div>` : ""}
               ${
                 ver.issues.length
                   ? `<ul class="gc-drawer-verify-issues">${ver.issues.map((iss) => `<li>${esc(iss)}</li>`).join("")}</ul>`
                   : ""
               }
             </div>`
          : ""
      }
    </div>`;
}

function renderLiveMemberBubbleHtml(chat, m, { isParallel = false, idPrefix = "gc-live-", flatMainStream = false } = {}) {
  const rt = m.runtime || {};
  const wl = Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [];
  const elapsed = rt.startedAt ? fmtDuration(Math.max(0, Date.now() - rt.startedAt)) : "";
  const pendingCount = rt.pendingCount || 0;
  const instanceBadge = getMemberInstanceBadge(m, chat.members);
  const taskStripHtml = m.currentTask
    ? `<div class="gc-live-task-strip"><span class="gc-live-task-text" title="${esc(m.currentTask)}">${esc(m.currentTask)}</span></div>`
    : "";
  const fallbackTypingText = normalizeLiveActivityText(rt.lastActivity) || "正在思考与执行...";
  const wlHtml = wl.length
    ? renderWorkLogGroup(wl, {
        groupId: `live:chat:${chat.id}:${m.id}`,
        isLive: true,
        titlePrefix: "正在思考与执行...",
        fallbackActivity: rt.lastActivity || "",
        diffStats: rt.diffStats,
        compactDefault: true,
        flat: flatMainStream,
      })
    : flatMainStream
      ? `<div class="gc-typing-line is-flat">
           <span class="wl-flat-lead-icon" aria-hidden="true">${SVG.terminal}</span>
           <span class="shimmer-text" title="${esc(fallbackTypingText)}">${esc(fallbackTypingText)}</span>
         </div>`
      : `<div class="gc-typing-line">
           <span class="gc-typing-dots"><span></span><span></span><span></span></span>
           <span class="shimmer-text" title="${esc(fallbackTypingText)}">${esc(fallbackTypingText)}</span>
         </div>`;
  const showRoleBadge = shouldShowRoleBadge({ label: m.label, roleTag: m.roleTag || m.role });
  const progressHtml = renderLiveProgressBlockHtml(chat, m);
  const isQueuePopOpen = Boolean(
    state.openQueuePopover &&
      state.openQueuePopover.chatId === chat.id &&
      state.openQueuePopover.memberId === m.id,
  );
  if (flatMainStream) {
    return `
  <div class="gc-row gc-row-member gc-row-live gc-row-live-flat" id="${esc(idPrefix)}${esc(m.id)}" data-role="${esc(m.role || "moderator")}">
    <div class="gc-msg-col gc-msg-col-flat">
      <div class="gc-live-flat-head">
        <span class="gc-live-flat-status"><span class="shimmer-text">思考中</span></span>
        ${elapsed ? `<span class="gc-live-flat-elapsed mono" data-elapsed-chat="${esc(chat.id)}" data-elapsed-member="${esc(m.id)}">· ${esc(elapsed)}</span>` : ""}
        ${pendingCount > 0 ? `<button type="button" class="gc-queue-pill${isQueuePopOpen ? " is-open" : ""}" data-open-queue-popover="${esc(m.id)}" data-queue-chat-id="${esc(chat.id)}" title="点击查看并管理排队消息" aria-expanded="${isQueuePopOpen ? "true" : "false"}">排队 ${pendingCount} ▾</button>` : ""}
        ${
          isParallel
            ? `<div class="gc-live-head-actions">
                 <button type="button" class="gc-live-abort-x" data-abort-member="${esc(m.id)}" data-clear-queue="1" title="定向打断 ${esc(m.label)}${pendingCount > 0 ? " 并清空排队" : ""}" aria-label="定向打断 ${esc(m.label)}">${SVG.close}</button>
               </div>`
            : ""
        }
      </div>
      ${progressHtml}
      <div class="gc-live-flat-body">
        ${taskStripHtml}
        ${wlHtml}
      </div>
    </div>
  </div>`;
  }
  return `
  <div class="gc-row gc-row-member gc-row-live" id="${esc(idPrefix)}${esc(m.id)}" data-role="${esc(m.role || "moderator")}">
    ${renderRoleAvatar(m.role, { size: "md", label: m.label, busy: true, instanceBadge, title: getMemberTooltip(m) })}
    <div class="gc-msg-col">
      <div class="gc-msg-head">
        <span class="gc-sender-name" title="${esc(getMemberTooltip(m))}">${esc(m.label)}</span>
        ${showRoleBadge ? `<span class="gc-role-badge gc-role-${esc(m.role)}">${esc(m.roleTag || m.role)}</span>` : ""}
        <span class="gc-live-pill"><span class="shimmer-text">思考中</span></span>
        ${elapsed ? `<span class="gc-msg-time mono" data-elapsed-chat="${esc(chat.id)}" data-elapsed-member="${esc(m.id)}">${esc(elapsed)}</span>` : ""}
        ${pendingCount > 0 ? `<button type="button" class="gc-queue-pill${isQueuePopOpen ? " is-open" : ""}" data-open-queue-popover="${esc(m.id)}" data-queue-chat-id="${esc(chat.id)}" title="点击查看并管理排队消息" aria-expanded="${isQueuePopOpen ? "true" : "false"}">排队 ${pendingCount} ▾</button>` : ""}
        ${
          isParallel
            ? `<div class="gc-live-head-actions">
                 <button type="button" class="gc-live-abort-x" data-abort-member="${esc(m.id)}" data-clear-queue="1" title="定向打断 ${esc(m.label)}${pendingCount > 0 ? " 并清空排队" : ""}" aria-label="定向打断 ${esc(m.label)}">${SVG.close}</button>
               </div>`
            : ""
        }
      </div>
      <div class="gc-bubble gc-bubble-member gc-bubble-live" data-role="${esc(m.role || "moderator")}">
        ${progressHtml}
        <div class="gc-live-card-body">
          ${taskStripHtml}
          ${wlHtml}
        </div>
      </div>
    </div>
  </div>`;
}

function hasAttachedBarContent(bar) {
  if (!bar) return false;
  if (typeof bar.childElementCount === "number") {
    return bar.childElementCount > 0 || Boolean(String(bar.textContent || "").trim());
  }
  return Boolean(String(bar.textContent || bar.innerHTML || "").trim());
}

function syncAttachedBarVisibility(container, chat) {
  if (!container || !chat) return;
  const pane = container.querySelector(".gc-pane");
  if (!pane || pane.getAttribute("data-chat-pane-id") !== chat.id) return;
  const bar = container.querySelector("[data-attached-bar]");
  if (!bar) return;
  if (!hasAttachedBarContent(bar)) {
    bar.classList.add("hidden");
    return;
  }
  const busyMembers = getSortedBusyMembers(chat, { onlyModerator: true }).filter(
    (m) => m && (!m.role || m.role === "moderator"),
  );
  if (busyMembers.length === 0) {
    bar.classList.add("hidden");
    return;
  }
  if (busyMembers.length >= 2) {
    bar.classList.remove("hidden");
    return;
  }
  const scroller = container.querySelector("[data-timeline-scroll]");
  const onlyMember = busyMembers[0];
  const liveEl = onlyMember
    ? container.querySelector(`#gc-live-${CSS.escape(onlyMember.id)}`)
    : null;
  if (!scroller || !liveEl) {
    bar.classList.remove("hidden");
    return;
  }
  const atBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 96;
  let bubbleVisible = false;
  if (!atBottom) {
    const scRect = scroller.getBoundingClientRect();
    const elRect = liveEl.getBoundingClientRect();
    bubbleVisible = elRect.height > 0 && elRect.bottom > scRect.top + 28 && elRect.top < scRect.bottom - 24;
  }
  bar.classList.toggle("hidden", atBottom || bubbleVisible);
}

function updateLiveAreaForSlot(slotName, container, view, { skipAutoScroll = false } = {}) {
  if (!view || view.kind !== "chat") return;
  const chat = state.chats.find((c) => c.id === view.id);
  if (!chat) return;
  if (container.querySelector('[data-chat-loading-skeleton="1"]')) return;
  const pane = container.querySelector(".gc-pane");
  if (pane && pane.getAttribute("data-chat-pane-id") !== chat.id) return;

  const bar = container.querySelector("[data-attached-bar]");
  const liveStream = container.querySelector("[data-live-stream]");
  const scroller = container.querySelector("[data-timeline-scroll]");
  const canAutoScroll =
    !skipAutoScroll &&
    Boolean(scroller) &&
    scroller.getAttribute?.("data-timeline-restored") !== "0" &&
    !shouldSuppressTimelineAutoScroll(container, "chat", chat.id);
  const wasAtBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;

  // Main chat strictly renders only moderator live streams; sub-role running state converges to the topbar members pill
  const isModFn = (m) => Boolean(m && (!m.role || m.role === "moderator"));
  const busyMembers = getSortedBusyMembers(chat, { onlyModerator: true }).filter(isModFn);
  const activeBusy = getSortedBusyMembers(chat, { onlyModerator: true, onlyActiveBubble: true }).filter(isModFn);
  const allMembers = Array.isArray(chat.members) ? chat.members : [];
  const subBusyMembers = allMembers.filter((m) => m && m.role && m.role !== "moderator" && (m.runtime?.busy || m.runtime?.inTurn));
  const runningCount = allMembers.filter((m) => m.runtime?.busy || m.runtime?.inTurn).length;
  const activeInterruptible = allMembers.filter(
    (m) => m.runtime?.busy || m.runtime?.inTurn || (m.runtime?.pendingCount || 0) > 0,
  );
  const isParallelRun = busyMembers.length >= 2;
  if (busyMembers.length <= 3) state.liveBarExpanded.delete(chat.id);
  const isBarExpanded = state.liveBarExpanded.has(chat.id);
  const dispatch = chat.activeDispatch && chat.activeDispatch.status === "running" ? chat.activeDispatch : null;
  const dispatchTasks = Array.isArray(dispatch?.tasks) ? dispatch.tasks : [];
  const dispatchDone = dispatchTasks.filter((t) => t.status === "done").length;

  const syncPillInDom = () => {
    if (typeof syncTopbarMembersPill === "function") {
      syncTopbarMembersPill(container, chat);
      return;
    }
    const membersPillEl = container.querySelector(".gc-topbar-members-pill[data-toggle-members]");
    if (!membersPillEl) return;
    const subBusyCount = subBusyMembers.length;
    const interruptedCount = allMembers.filter(
      (m) => !(m.runtime?.busy || m.runtime?.inTurn) && m.status === "interrupted",
    ).length;
    const pulseEl = membersPillEl.querySelector("[data-topbar-busy-dot]");
    if (pulseEl) pulseEl.classList.toggle("hidden", subBusyCount === 0);
    const runCountEl = membersPillEl.querySelector("[data-topbar-running-count]");
    if (runCountEl) {
      runCountEl.classList.toggle("hidden", subBusyCount === 0);
      runCountEl.textContent = subBusyCount > 0 ? `${subBusyCount}运行` : "";
    }
    const intDotEl = membersPillEl.querySelector("[data-topbar-interrupted-dot]");
    if (intDotEl) intDotEl.classList.toggle("hidden", subBusyCount > 0 || interruptedCount === 0);
    membersPillEl.classList.toggle("has-sub-running", subBusyCount > 0);
    membersPillEl.title = `查看角色消息与成员管理 (${allMembers.length} 人${subBusyCount > 0 ? ` · ${subBusyCount} 运行中` : runningCount > 0 ? " · 主管理运行中" : interruptedCount > 0 ? ` · ${interruptedCount} 断点中断` : ""})`;
  };

  const stopBtn = container.querySelector("[data-t3-inline-stop]");
  if (stopBtn) {
    stopBtn.classList.toggle("hidden", activeInterruptible.length === 0);
    stopBtn.title =
      activeInterruptible.length >= 2
        ? `管理或打断并行角色 (${activeInterruptible.length} 人)`
        : "中止当前运行";
  }

  const liveSig = [
    isBarExpanded ? "e1" : "e0",
    dispatch ? `${dispatch.id}:${dispatchDone}/${dispatchTasks.length}` : "",
    ...busyMembers.map((m) => {
      const rt = m.runtime || {};
      const wl = Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [];
      const stepsOpen = !state.liveStepsCollapsed?.has(`${chat.id}:${m.id}`) ? 1 : 0;
      const diffSig = rt.diffStats ? `${rt.diffStats.added || 0}/${rt.diffStats.removed || 0}` : "";
      return `${m.id}:${m.specialty || ""}:${m.currentTask || ""}:${rt.busy ? 1 : 0}:${rt.inTurn ? 1 : 0}:${rt.startedAt || 0}:${rt.depsWarming ? 1 : 0}:${computePendingJobsSig(rt)}:${rt.lastActivity || ""}:${diffSig}:${computeLiveWorkLogSig(wl, rt.lastActivity)}:${stepsOpen}:${computeMemberProgressSig(m)}`;
    }),
    ...allMembers.map((m) => {
      const p = m.runtime?.progress;
      const v = m.runtime?.verification;
      return `${m.id}:${m.status || ""}:${m.runtime?.busy ? 1 : 0}:${m.runtime?.compacting ? 1 : 0}:${m.runtime?.compactingMode || ""}:${p?.source || ""}:${p?.percent ?? ""}:${p?.status || ""}:${p?.currentStepIndex || 0}:${p?.currentDetail || ""}:${v?.status || ""}:${v?.attempts || 0}:${v?.checkedAt || 0}`;
    }),
  ].join("||");
  if (typeof syncFailedMessageRetryButtons === "function") {
    syncFailedMessageRetryButtons(container, chat);
  }

  const liveKey = `chat:${chat.id}|main|${liveSig}`;
  const barNeedsHydration = Boolean(bar && busyMembers.length > 0 && !hasAttachedBarContent(bar));
  if (state.liveRenderKeys[slotName] === liveKey && !barNeedsHydration) {
    syncPillInDom();
    syncAttachedBarVisibility(container, chat);
    syncQueuePopoverForContainer(container, chat);
    const askChanged = window.WorkbenchAskUserQuestion?.syncHost?.(container, chat, {
      api,
      showToast,
      onChatUpdated: (updatedChat) => {
        if (updatedChat && updatedChat.id) upsertChatInState(updatedChat);
      },
    });
    const permChanged =
      typeof syncPermissionDockForContainer === "function"
        ? syncPermissionDockForContainer(container, chat)
        : false;
    if (typeof syncContextMeterForContainer === "function") {
      syncContextMeterForContainer(container, chat);
    }
    if (canAutoScroll && wasAtBottom && (askChanged || permChanged || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight > 2)) {
      if (typeof setTimelineScrollTopProgrammatic === "function") {
        setTimelineScrollTopProgrammatic(scroller, scroller.scrollHeight, { toBottom: true });
      } else {
        scroller.scrollTop = scroller.scrollHeight;
      }
    }
    return;
  }
  state.liveRenderKeys[slotName] = liveKey;

  if (bar) {
    if (!busyMembers.length) {
      bar.classList.add("hidden");
      bar.innerHTML = "";
    } else {
      const hasOverflow = busyMembers.length > 3;
      const visibleBusyMembers = hasOverflow && !isBarExpanded ? busyMembers.slice(0, 3) : busyMembers;
      const hiddenCount = busyMembers.length - visibleBusyMembers.length;
      const rowsHtml = `<div class="gc-live-bar-list">
        ${visibleBusyMembers
          .map((m) => {
            const rt = m.runtime || {};
            const prog = normalizeMemberProgress(m);
            const pct = prog && prog.percent !== null ? prog.percent : null;
            const elapsed = rt.busy && rt.startedAt ? fmtDuration(Math.max(0, Date.now() - rt.startedAt)) : "";
            const stepBrief = formatCompactRemainingHint(prog);
            const wl = Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [];
            const fallbackAct = rt.lastActivity || prog?.currentDetail || "";
            const liveText =
              stepBrief ||
              (wl.length ? formatLiveWorkLogSummary(wl, { fallbackActivity: fallbackAct }) : "") ||
              normalizeLiveActivityText(fallbackAct) ||
              (rt.depsWarming ? "后台预装 worktree 离线依赖..." : m.currentTask || "正在思考与执行...");
            const isQueuePopOpen = Boolean(
              state.openQueuePopover &&
                state.openQueuePopover.chatId === chat.id &&
                state.openQueuePopover.memberId === m.id,
            );
            return `
            <div class="gc-live-bar-row">
              <div class="composer-attached-left gc-live-bar-jump" data-jump-live-member="${esc(m.id)}" title="点击跳转至 ${esc(m.label)} 实时输出">
                <span class="gc-live-who gc-role-${esc(m.role)}">${esc(m.label)}</span>
                ${pct !== null ? `<span class="gc-live-bar-pct">${pct}%</span>` : ""}
                <span class="composer-attached-text shimmer-text" title="${esc(liveText)}">${esc(liveText)}</span>
              </div>
              <div class="composer-attached-meta">
                ${renderDiffStatHtml(rt.diffStats)}
                ${rt.depsWarming ? '<span class="tag">依赖预装</span>' : ""}
                ${rt.pendingCount > 0 ? `<button type="button" class="gc-queue-pill${isQueuePopOpen ? " is-open" : ""}" data-open-queue-popover="${esc(m.id)}" data-queue-chat-id="${esc(chat.id)}" title="点击查看并管理排队消息" aria-expanded="${isQueuePopOpen ? "true" : "false"}">排队 ${rt.pendingCount} ▾</button>` : ""}
                <span class="gc-live-bar-elapsed mono" data-elapsed-chat="${esc(chat.id)}" data-elapsed-member="${esc(m.id)}">${esc(elapsed)}</span>
              </div>
            </div>`;
          })
          .join("")}
      </div>`;
      const expandToggleHtml = hasOverflow
        ? `<button type="button" class="gc-live-bar-expand-btn" data-toggle-live-bar-expand>${isBarExpanded ? "收起" : `还有 ${hiddenCount} 位执行中 · 展开`}</button>`
        : "";
      bar.innerHTML = `${rowsHtml}${expandToggleHtml}`;

      bar.querySelector("[data-toggle-live-bar-expand]")?.addEventListener("click", () => {
        if (state.liveBarExpanded.has(chat.id)) state.liveBarExpanded.delete(chat.id);
        else state.liveBarExpanded.add(chat.id);
        state.liveRenderKeys[slotName] = "";
        updateLiveAreaForSlot(slotName, container, view);
      });

      bar.querySelectorAll("[data-jump-live-member]").forEach((el) => {
        el.addEventListener("click", () => {
          const mid = el.getAttribute("data-jump-live-member");
          focusMemberInChat(chat.id, mid, { container });
        });
      });

      bindQueuePopoverTriggers(bar, container, chat);
    }
  }

  // Update inline chronological live slots in-place; fall back to trailing liveStream if any slot is absent
  const activeBusyIds = new Set(activeBusy.map((m) => m.id));
  const slotEls = new Map();
  container.querySelectorAll("[data-live-member-slot]").forEach((slotEl) => {
    const mid = slotEl.getAttribute("data-live-member-slot");
    if (!activeBusyIds.has(mid)) {
      if (slotEl.innerHTML) slotEl.innerHTML = "";
      if (slotEl.dataset) slotEl.dataset.liveMemberSig = "";
      slotEl.classList.add("hidden");
    } else {
      slotEls.set(mid, slotEl);
    }
  });

  const updatedLiveRoots = [];
  const fallbackHtmlParts = [];
  for (const m of activeBusy) {
    const slotEl = slotEls.get(m.id);
    if (slotEl) {
      const rt = m.runtime || {};
      const wl = Array.isArray(rt.liveWorkLog) ? rt.liveWorkLog : [];
      const liveGroupId = `live:chat:${chat.id}:${m.id}`;
      const isGroupOpen = state.workGroupState.get(liveGroupId) ? 1 : 0;
      const stepsOpen = !state.liveStepsCollapsed?.has(`${chat.id}:${m.id}`) ? 1 : 0;
      const qPopOpen =
        state.openQueuePopover &&
        state.openQueuePopover.chatId === chat.id &&
        state.openQueuePopover.memberId === m.id
          ? 1
          : 0;
      const diffSig = rt.diffStats ? `${rt.diffStats.added || 0}/${rt.diffStats.removed || 0}` : "";
      const memberLiveSig = `${isParallelRun ? 1 : 0}|${m.label}|${m.currentTask || ""}|${rt.startedAt || 0}|${rt.pendingCount || 0}|${qPopOpen}|${rt.lastActivity || ""}|${diffSig}|${isGroupOpen}|${stepsOpen}|${computeMemberProgressSig(m)}|${computeLiveWorkLogSig(wl, rt.lastActivity)}`;
      slotEl.classList.remove("hidden");
      if (!slotEl.dataset || slotEl.dataset.liveMemberSig !== memberLiveSig || !slotEl.innerHTML) {
        if (slotEl.dataset) slotEl.dataset.liveMemberSig = memberLiveSig;
        slotEl.innerHTML = renderLiveMemberBubbleHtml(chat, m, { isParallel: isParallelRun, flatMainStream: true });
        bindWorkLogInteractions(slotEl);
        bindMemberInterruptButtons(slotEl, chat);
        bindLiveProgressInteractions(slotEl);
        bindQueuePopoverTriggers(slotEl, container, chat);
        updatedLiveRoots.push(slotEl);
      }
    } else {
      fallbackHtmlParts.push(renderLiveMemberBubbleHtml(chat, m, { isParallel: isParallelRun, flatMainStream: true }));
    }
  }

  if (liveStream) {
    const fallbackHtml = fallbackHtmlParts.join("");
    liveStream.classList.toggle("hidden", !fallbackHtml);
    if (liveStream.innerHTML !== fallbackHtml) {
      liveStream.innerHTML = fallbackHtml;
      if (fallbackHtml) {
        bindWorkLogInteractions(liveStream);
        bindMemberInterruptButtons(liveStream, chat);
        bindLiveProgressInteractions(liveStream);
        bindQueuePopoverTriggers(liveStream, container, chat);
        updatedLiveRoots.push(liveStream);
      }
    }
  }

  // Clear cached bar percentages and live fold state for members that are no longer busy so next turn starts cleanly
  for (const m of chat.members || []) {
    if (!m.runtime?.busy && !m.runtime?.inTurn) {
      state.liveLastPercent.delete(`${chat.id}:${m.id}`);
      state.liveStepsCollapsed?.delete?.(`${chat.id}:${m.id}`);
      const liveGroupId = `live:chat:${chat.id}:${m.id}`;
      state.workGroupState.delete(liveGroupId);
      const rowPrefix = `${liveGroupId}:`;
      for (const rk of state.workRowState.keys()) {
        if (String(rk).startsWith(rowPrefix)) state.workRowState.delete(rk);
      }
      if (typeof purgeWorkLogLazyCachesForPrefix === "function") {
        purgeWorkLogLazyCachesForPrefix(liveGroupId);
      }
    }
  }

  syncPillInDom();

  if (canAutoScroll && wasAtBottom) {
    if (typeof setTimelineScrollTopProgrammatic === "function") {
      setTimelineScrollTopProgrammatic(scroller, scroller.scrollHeight, { toBottom: true });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
  }
  syncAttachedBarVisibility(container, chat);
  syncQueuePopoverForContainer(container, chat);
  window.WorkbenchAskUserQuestion?.syncHost?.(container, chat, {
    api,
    showToast,
    onChatUpdated: (updatedChat) => {
      if (updatedChat && updatedChat.id) upsertChatInState(updatedChat);
    },
  });
  if (typeof syncPermissionDockForContainer === "function") {
    syncPermissionDockForContainer(container, chat);
  }
  if (typeof syncContextMeterForContainer === "function") {
    syncContextMeterForContainer(container, chat);
  }
  if (canAutoScroll && wasAtBottom) {
    if (typeof setTimelineScrollTopProgrammatic === "function") {
      setTimelineScrollTopProgrammatic(scroller, scroller.scrollHeight, { toBottom: true });
    } else {
      scroller.scrollTop = scroller.scrollHeight;
    }
    if (typeof saveTimelineScrollState === "function") {
      saveTimelineScrollState(container, { slotName });
    }
  }
  if (bar && busyMembers.length) bindWorkbenchChatLinks(bar, chat.id);
  for (const lr of updatedLiveRoots) bindWorkbenchChatLinks(lr, chat.id);
  window.AgentWorkbench?.onLiveTick?.(chat);
}

// ==================== Multi-Role Collaboration Chat Helpers ====================

function getOwnerAvatarText() {
  const name = String(state.status?.account?.myDisplayName || "").trim();
  return name ? name.slice(0, 1) : "我";
}

function parseOwnedPathsInput(raw) {
  return String(raw || "")
    .split(/[,，\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function getMemberInstanceBadge(member, members = []) {
  if (!member || member.role === "moderator" || member.role === "owner") return "";
  const sameRole = (members || []).filter((x) => x.role === member.role);
  const idx = Number(member.instanceIndex || 0);
  if (sameRole.length <= 1 && idx <= 1) return "";
  if (idx >= 1) return String(idx);
  const pos = sameRole.findIndex((x) => x.id === member.id);
  return pos >= 0 ? String(pos + 1) : "";
}

function sortMembersForDisplay(members = []) {
  const rank = { moderator: 0, dev: 1, qa: 2, mr_review: 3, custom: 4 };
  return (members || [])
    .map((m, i) => ({ m, i }))
    .sort((a, b) => {
      const ra = rank[a.m.role] ?? 5;
      const rb = rank[b.m.role] ?? 5;
      if (ra !== rb) return ra - rb;
      return a.i - b.i;
    })
    .map((x) => x.m);
}

function getChatTeamStats(chat) {
  if (chat?.teamStats) return chat.teamStats;
  const members = chat?.members || [];
  const cc = state.config?.collab || {};
  const sc = chat?.scaling || {};
  const devs = members.filter((m) => m.role === "dev");
  const qas = members.filter((m) => m.role === "qa");
  const dynamics = members.filter((m) => m.dynamic);
  return {
    devCount: devs.length,
    devBusy: devs.filter((m) => m.runtime?.busy || m.runtime?.inTurn).length,
    devIdle: devs.filter((m) => !(m.runtime?.busy || m.runtime?.inTurn)).length,
    maxDev: Number(sc.maxDev || cc.maxDevInstances || 4),
    qaCount: qas.length,
    qaBusy: qas.filter((m) => m.runtime?.busy || m.runtime?.inTurn).length,
    qaIdle: qas.filter((m) => !(m.runtime?.busy || m.runtime?.inTurn)).length,
    maxQa: Number(sc.maxQa || cc.maxQaInstances || 3),
    dynamicCount: dynamics.length,
    maxTotalDynamic: Number(sc.maxTotalDynamic || cc.maxTotalDynamicMembers || 8),
  };
}

function getIdleDynamicMembers(chat) {
  return (chat?.members || []).filter(
    (m) =>
      m.dynamic &&
      !m.builtin &&
      m.role !== "moderator" &&
      !m.runtime?.busy &&
      !m.runtime?.inTurn &&
      !(m.runtime?.pendingCount > 0),
  );
}

async function cleanupIdleDynamicMembers(chatId) {
  const res = await api(`/api/chats/${encodeURIComponent(chatId)}/members/cleanup-idle`, {
    method: "POST",
    body: "{}",
  });
  if (res.chat) upsertChatInState(res.chat);
  const removed = Array.isArray(res.removed) ? res.removed : [];
  if (removed.length > 0) {
    showToast(`已清理 ${removed.length} 位空闲动态角色：${removed.map((r) => r.label).join("、")}`);
  } else {
    showToast("当前没有可清理的空闲动态角色");
  }
  return res;
}

function renderSpecialtyPillHtml(specialty, { title = "", compact = false } = {}) {
  const s = String(specialty || "").trim();
  if (!s) return "";
  return `<span class="gc-specialty-pill${compact ? " compact" : ""}" title="${esc(title || s)}">${esc(s)}</span>`;
}

function renderOwnedPathsHtml(paths, { max = 3 } = {}) {
  const list = Array.isArray(paths) ? paths.map((p) => String(p || "").trim()).filter(Boolean) : [];
  if (!list.length) return "";
  const shown = list.slice(0, max);
  const rest = list.length - shown.length;
  return `<span class="gc-path-chips" title="${esc(list.join(", "))}">${shown
    .map((p) => `<code class="gc-path-chip">${esc(p)}</code>`)
    .join("")}${rest > 0 ? `<span class="gc-path-more">+${rest}</span>` : ""}</span>`;
}

function getMemberTooltip(m) {
  if (!m) return "";
  const lines = [`${m.label}${m.roleTag ? ` (${m.roleTag})` : ""}`];
  if (m.engine !== "mr_gateway") {
    const prov = normalizeCliProviderId(m.provider || "agy");
    const mdl = m.effectiveModel || m.model || "";
    if (mdl || prov !== "agy") {
      lines.push(`模型: ${formatProviderModelDisplay(prov, mdl, m.effort || "")}`);
    }
  }
  if (m.specialty) lines.push(`分工方向: ${m.specialty}`);
  if (m.currentTask) lines.push(`当前任务: ${m.currentTask}`);
  if (Array.isArray(m.ownedPaths) && m.ownedPaths.length) lines.push(`负责路径: ${m.ownedPaths.join(", ")}`);
  if (!m.runtime?.busy && m.status === "interrupted") {
    lines.push("状态: 断点中断（等待恢复）");
  } else if (!m.runtime?.busy && (m.status === "error" || m.status === "failed")) {
    lines.push("状态: 执行失败");
  }
  if (m.allocationReason) lines.push(`分配原因: ${m.allocationReason}`);
  const prog = normalizeMemberProgress(m);
  if (
    prog &&
    !isActivityOnlyProgress(prog) &&
    (prog.percent !== null || prog.currentStepTitle || prog.remainingSummary) &&
    prog.status !== "idle"
  ) {
    const stepPart =
      prog.totalSteps > 0 && prog.currentStepIndex > 0
        ? `第${prog.currentStepIndex}/${prog.totalSteps}步${prog.currentStepTitle ? `：${prog.currentStepTitle}` : ""}`
        : prog.currentStepTitle || "";
    const pctPart = prog.percent !== null ? `${prog.percent}%` : "";
    const head = pctPart && stepPart ? `${pctPart}（${stepPart}）` : pctPart || stepPart;
    const remPart = prog.remainingSummary && prog.remainingSummary !== stepPart ? prog.remainingSummary : "";
    const combined = [head, remPart].filter(Boolean).join(" · ");
    if (combined) lines.push(`进度: ${combined}`);
  } else if (m.runtime?.busy) {
    const rawAct = m.runtime?.lastActivity || prog?.currentDetail || "";
    const actText =
      (typeof normalizeLiveActivityText === "function" ? normalizeLiveActivityText(rawAct) : rawAct) || rawAct;
    if (actText) lines.push(`实时状态: ${actText}`);
  } else if (prog && isActivityOnlyProgress(prog) && prog.status !== "idle") {
    if (prog.status === "aborted") {
      const detail = prog.currentDetail && prog.currentDetail !== "已中止" ? `（${prog.currentDetail}）` : "";
      lines.push(`状态: 已中止${detail}`);
    } else if (prog.status === "error") {
      const hasErrLine = m.status === "error" || m.status === "failed";
      const detail = prog.currentDetail && prog.currentDetail !== "执行失败" ? prog.currentDetail : "";
      if (!hasErrLine) {
        lines.push(`状态: 执行失败${detail ? `（${detail}）` : ""}`);
      } else if (detail) {
        lines.push(`详情: ${detail}`);
      }
    } else if (prog.status === "queued" && !(m.runtime?.pendingCount > 0)) {
      lines.push(`状态: ${prog.currentDetail || "排队等待处理"}`);
    }
  }
  const ver = normalizeMemberVerification(m);
  if (ver && ver.status !== "idle") {
    const verTip = formatVerificationTooltip(ver).replace(/\n/g, " · ");
    if (verTip) lines.push(`完工核验: ${verTip}`);
  }
  if ((m.runtime?.pendingCount || 0) > 0) lines.push(`排队消息: ${m.runtime.pendingCount} 条`);
  return lines.join("\n");
}

function focusMemberInChat(chatId, memberId, { container = null } = {}) {
  if (!chatId || !memberId) return;
  const chat = state.chats.find((c) => c.id === chatId);
  const targetMember = chat?.members?.find((m) => m.id === memberId) || null;
  if (targetMember && targetMember.role && targetMember.role !== "moderator") {
    if (window.AgentWorkbench?.openRoleMessages) {
      window.AgentWorkbench.openRoleMessages(chatId, memberId);
      return;
    }
    if (window.AgentWorkbench) {
      window.AgentWorkbench.openTab(chatId, { kind: "members", title: "群成员" });
      return;
    }
  }
  const host = container && container.isConnected
    ? container
    : state.chatComposerCtrls.get(chatId)?.container || document.getElementById("primaryPane");
  const flashEl = (el) => {
    if (!el) return false;
    el.scrollIntoView({ behavior: "smooth", block: "center" });
    el.classList.remove("gc-flash");
    void el.offsetWidth;
    el.classList.add("gc-flash");
    return true;
  };
  if (host) {
    const liveEl = host.querySelector(`#gc-live-${CSS.escape(memberId)}`);
    if (liveEl && !liveEl.closest(".hidden")) {
      flashEl(liveEl);
      return;
    }
    const msgs = host.querySelectorAll(`[data-sender-member-id="${CSS.escape(memberId)}"]`);
    if (msgs.length > 0) {
      const targetMsg = msgs[msgs.length - 1];
      revealMessageElement(targetMsg, chatId);
      flashEl(targetMsg);
      return;
    }
  }
  const exists = Boolean(targetMember);
  if (exists && window.AgentWorkbench) {
    window.AgentWorkbench.openTab(chatId, { kind: "members", title: "群成员" });
  } else if (exists) {
    showToast("该角色暂未发言");
  }
}

function renderRoleAvatar(
  role,
  { size = "md", label = "", busy = false, status = "", clickable = false, memberId = "", instanceBadge = "", title = "" } = {},
) {
  let inner = SVG.sparkles;
  let roleCls = `gc-av-${role || "moderator"}`;
  if (role === "owner") {
    inner = `<span class="gc-av-char">${esc(getOwnerAvatarText())}</span>`;
  } else if (role === "mr_review") {
    inner = SVG.branch;
  } else if (role === "dev") {
    inner = SVG.terminal;
  } else if (role === "qa") {
    inner = SVG.flask;
  } else if (role === "autoreply") {
    inner = SVG.sparkles;
    roleCls = "gc-av-autoreply";
  } else if (role === "custom") {
    inner = SVG.tool;
  } else {
    inner = SVG.sparkles;
    roleCls = "gc-av-moderator";
  }

  const idxNum = Number(instanceBadge || 0);
  const varCls = idxNum >= 1 && (role === "dev" || role === "qa") ? ` gc-av-var-${((idxNum - 1) % 4) + 1}` : "";
  const idxHtml = instanceBadge && size !== "xs" ? `<span class="gc-av-idx">${esc(instanceBadge)}</span>` : "";

  const tag = clickable ? "button" : "span";
  const tip = title || (clickable ? `点击 @${label}` : label);
  const clickAttrs = clickable
    ? `type="button" data-mention-id="${esc(memberId)}" data-mention-label="${esc(label)}" title="${esc(tip)}"`
    : tip
      ? `title="${esc(tip)}"`
      : "";

  return `<${tag} class="gc-avatar gc-av-${size} ${roleCls}${varCls} ${busy ? "is-busy" : ""} ${clickable ? "clickable" : ""}" ${clickAttrs}>${inner}${idxHtml}</${tag}>`;
}

function allocModeLabel(mode) {
  if (mode === "spawned") return { text: "新增", cls: "is-spawned" };
  if (mode === "reused") return { text: "复用", cls: "is-reused" };
  if (mode === "cap_queued") return { text: "排队", cls: "is-queued" };
  return null;
}

function allocStatusBadge(status) {
  if (status === "running") return { dot: "is-running", text: "执行中", cls: "is-running" };
  if (status === "done") return { dot: "green", text: "已完成", cls: "is-done" };
  if (status === "error") return { dot: "red", text: "异常", cls: "is-error" };
  if (status === "aborted") return { dot: "amber", text: "已中断", cls: "is-aborted" };
  return { dot: "gray", text: "就绪", cls: "" };
}

function renderAllocationCardHtml(chat, action, memberById, { flat = false } = {}) {
  const allocations = Array.isArray(action.allocations) ? action.allocations : [];
  const members = chat.members || [];
  const dispatch = chat.activeDispatch && action.batchId && chat.activeDispatch.id === action.batchId ? chat.activeDispatch : null;
  const dispatchTasks = Array.isArray(dispatch?.tasks) ? dispatch.tasks : [];

  let statusPlain = `${allocations.length} 项分工`;
  let headerPill = `<span class="gc-alloc-pill">${allocations.length} 项分工</span>`;
  if (dispatch && dispatchTasks.length) {
    const done = dispatchTasks.filter((t) => t.status === "done").length;
    const failed = dispatchTasks.filter((t) => t.status === "error").length;
    const total = dispatchTasks.length;
    statusPlain =
      dispatch.status === "running"
        ? `进行中 ${done}/${total}`
        : dispatch.status === "completed"
          ? `已完成 ${done}/${total}`
          : dispatch.status === "partial_failed"
            ? `部分失败 ${done}/${total}${failed ? ` · ${failed}异常` : ""}`
            : dispatch.status === "superseded"
              ? `已更新 ${done}/${total}`
              : `${done}/${total}`;
    headerPill = `<span class="gc-alloc-pill is-${esc(dispatch.status)}">${esc(statusPlain)}</span>`;
  } else if (action.ok === false) {
    statusPlain = "分配失败";
    headerPill = `<span class="gc-alloc-pill is-partial_failed">分配失败</span>`;
  }

  if (flat) {
    const flatRowsHtml = allocations
      .map((al) => {
        const liveM = al.memberId ? memberById.get(al.memberId) : null;
        const batchTask =
          (al.taskId && dispatchTasks.find((t) => t.taskId === al.taskId)) ||
          dispatchTasks.find((t) => t.memberId === al.memberId);
        const isBusyForThisBatch =
          Boolean(liveM?.runtime?.busy) &&
          (!action.batchId || !liveM?.runtime?.activeBatchId || liveM.runtime.activeBatchId === action.batchId);
        const effStatus = batchTask?.status || (isBusyForThisBatch ? "running" : liveM ? "done" : "");
        const st = effStatus ? allocStatusBadge(effStatus) : null;
        const label = al.label || liveM?.label || al.memberId || "角色";
        const clickable = Boolean(al.memberId && liveM);
        const statusPhrase =
          effStatus === "running"
            ? "正在工作"
            : effStatus === "done"
              ? "已完成"
              : effStatus === "error"
                ? "执行异常"
                : effStatus === "aborted"
                  ? "已中断"
                  : "已就绪";
        const detail = al.taskSummary ? String(al.taskSummary).trim() : "";
        const tag = clickable ? "button" : "div";
        const extraAttr = clickable
          ? ` type="button" data-focus-member="${esc(al.memberId)}" title="点击在右侧角色抽屉查看 ${esc(label)}"`
          : "";
        return `
          <${tag} class="gc-alloc-flat-row${clickable ? " clickable" : ""}${effStatus === "error" ? " is-error" : ""}"${extraAttr}>
            <span class="status-dot ${st ? st.dot : "idle"}"></span>
            <span class="gc-alloc-flat-name">${esc(label)}</span>
            <span class="gc-alloc-flat-desc">${esc(detail || statusPhrase)}</span>
            ${detail ? `<span class="gc-alloc-flat-state${st ? ` ${st.cls}` : ""}">${esc(statusPhrase)}</span>` : ""}
            ${clickable ? SVG.chevronRight : ""}
          </${tag}>`;
      })
      .join("");
    return `
      <div class="gc-alloc-flat${action.ok === false ? " is-failed" : ""}">
        <div class="gc-alloc-flat-head">
          <span class="wl-flat-lead-icon" aria-hidden="true">${SVG.users}</span>
          <span class="gc-alloc-flat-title">${esc(action.planTitle || action.label || "并行分工方案")}</span>
          <span class="gc-alloc-flat-meta">· ${esc(statusPlain)}</span>
        </div>
        ${flatRowsHtml ? `<div class="gc-alloc-flat-list">${flatRowsHtml}</div>` : action.summary || action.reason ? `<div class="gc-alloc-flat-reason">${esc(action.summary || action.reason)}</div>` : ""}
      </div>`;
  }

  const rowsHtml = allocations
    .map((al) => {
      const liveM = al.memberId ? memberById.get(al.memberId) : null;
      const batchTask =
        (al.taskId && dispatchTasks.find((t) => t.taskId === al.taskId)) ||
        dispatchTasks.find((t) => t.memberId === al.memberId);
      const isBusyForThisBatch =
        Boolean(liveM?.runtime?.busy) &&
        (!action.batchId || !liveM?.runtime?.activeBatchId || liveM.runtime.activeBatchId === action.batchId);
      const effStatus = batchTask?.status || (isBusyForThisBatch ? "running" : liveM ? "done" : "");
      const st = effStatus ? allocStatusBadge(effStatus) : null;
      const modeInfo = allocModeLabel(al.mode);
      const role = al.role || liveM?.role || "dev";
      const label = al.label || liveM?.label || al.memberId || "角色";
      const specialty = al.specialty || liveM?.specialty || "";
      const ownedPaths = Array.isArray(al.ownedPaths) && al.ownedPaths.length ? al.ownedPaths : liveM?.ownedPaths || [];
      const instIdx = liveM ? getMemberInstanceBadge(liveM, members) : "";
      const clickable = Boolean(al.memberId && liveM);
      return `
        <div class="gc-alloc-worker-row${clickable ? " clickable" : ""}" ${clickable ? `data-focus-member="${esc(al.memberId)}" title="点击定位到 ${esc(label)} 的实时进度或发言"` : ""}>
          <div class="gc-alloc-worker-top">
            ${st ? `<span class="status-dot ${st.dot}"></span>` : ""}
            ${renderRoleAvatar(role, { size: "xs", label, busy: effStatus === "running", instanceBadge: instIdx })}
            <span class="gc-alloc-worker-name">${esc(label)}</span>
            <span class="gc-role-badge gc-role-${esc(role)}">${esc(liveM?.roleTag || (role === "dev" ? "研发" : role === "qa" ? "测试" : role))}</span>
            ${renderSpecialtyPillHtml(specialty, { compact: true })}
            ${modeInfo ? `<span class="gc-alloc-mode ${modeInfo.cls}">${modeInfo.text}</span>` : ""}
            ${st ? `<span class="gc-alloc-status ${st.cls}">${st.text}</span>` : ""}
          </div>
          ${al.taskSummary ? `<div class="gc-alloc-worker-task">${esc(al.taskSummary)}</div>` : ""}
          ${ownedPaths.length ? `<div class="gc-alloc-worker-paths">${renderOwnedPathsHtml(ownedPaths, { max: 4 })}</div>` : ""}
        </div>`;
    })
    .join("");

  return `
    <div class="gc-alloc-card${action.ok === false ? " is-failed" : ""}">
      <div class="gc-alloc-head">
        <span class="gc-alloc-icon">${SVG.users}</span>
        <span class="gc-alloc-title">${esc(action.planTitle || action.label || "并行分工方案")}</span>
        ${headerPill}
      </div>
      ${action.reason ? `<div class="gc-alloc-reason">${esc(action.reason)}</div>` : ""}
      ${rowsHtml ? `<div class="gc-alloc-worker-list">${rowsHtml}</div>` : action.summary ? `<div class="gc-alloc-reason">${esc(action.summary)}</div>` : ""}
    </div>`;
}

function formatSystemTimelineText(rawText) {
  const full = String(rawText || "").trim();
  if (!full) return { text: "", full: "", simplified: false };

  let text = full;
  const mrHeadMatch = text.match(/^([^\s（）()]+(?:\s+!\d+)?|!\d+)\s*已合入\s+([^\s（）()·]+)/);
  if (mrHeadMatch) {
    const mrHead = mrHeadMatch[0];
    let rest = text.slice(mrHead.length);
    const openCh = rest[0];
    if (openCh === "（" || openCh === "(") {
      const closeCh = openCh === "（" ? "）" : ")";
      let depth = 0;
      let endIdx = -1;
      for (let i = 0; i < rest.length; i++) {
        if (rest[i] === openCh) depth++;
        else if (rest[i] === closeCh) {
          depth--;
          if (depth === 0) {
            endIdx = i;
            break;
          }
        }
      }
      if (endIdx > 0) {
        const inner = rest.slice(1, endIdx).trim();
        const after = rest.slice(endIdx + 1);
        const mrIdMatch = mrHead.match(/!\d+/);
        const isDuplicateInner =
          !inner ||
          inner === "已完成" ||
          /已(?:成功)?合入|已合并/.test(inner) ||
          (mrIdMatch && inner.includes(mrIdMatch[0]));
        if (isDuplicateInner) {
          rest = after;
        }
      }
    }
    text = `${mrHead}${rest}`;
  }

  text = text
    .replace(/·\s*已自动清理独立\s*worktree/g, "· 已清理 worktree")
    .replace(/·\s*已自动清理\s*worktree/g, "· 已清理 worktree")
    .replace(/\s+/g, " ")
    .trim();

  return { text, full, simplified: text !== full };
}

function systemPillIconHtml(level) {
  if (level === "error") return SVG.sysError;
  if (level === "warn") return SVG.sysWarn;
  if (level === "success") return SVG.sysSuccess;
  return SVG.sysInfo;
}

function renderSystemTimelineItemHtml(chat, item, memberById, { msgIdPrefix = "gc-msg-", flat = false } = {}) {
  const meta = item.meta && typeof item.meta === "object" ? item.meta : null;
  const evType = meta?.eventType || "";
  const rowDomId = `${msgIdPrefix}${item.id}`;

  if (evType === "dispatch_batch_done") {
    const workers = Array.isArray(meta.workers) ? meta.workers : [];
    const total = Number(meta.total || workers.length || 0);
    const completed = Number(meta.completed || 0);
    const failed = Number(meta.failed || 0);
    const aborted = Number(meta.aborted || 0);
    const statusCls = failed > 0 ? "is-partial_failed" : aborted > 0 ? "is-superseded" : "is-completed";
    const summaryPill =
      failed > 0
        ? `${completed}/${total} 完成 · ${failed} 异常`
        : aborted > 0
          ? `${completed}/${total} 完成 · ${aborted} 中断`
          : `${completed}/${total} 全部完成`;
    if (flat) {
      const flatWorkerRows = workers
        .map((w) => {
          const st = allocStatusBadge(w.status);
          const liveM = w.memberId ? memberById.get(w.memberId) : null;
          const clickable = Boolean(w.memberId && liveM);
          const tag = clickable ? "button" : "div";
          const extra = clickable
            ? ` type="button" data-focus-member="${esc(w.memberId)}" title="点击在右侧角色抽屉查看 ${esc(w.label)}"`
            : "";
          return `
            <${tag} class="gc-alloc-flat-row${clickable ? " clickable" : ""}${w.status === "error" ? " is-error" : ""}"${extra}>
              <span class="status-dot ${st.dot}"></span>
              <span class="gc-alloc-flat-name">${esc(w.label)}</span>
              <span class="gc-alloc-flat-desc">${esc(w.specialty || st.text)}</span>
              ${w.specialty ? `<span class="gc-alloc-flat-state ${st.cls}">${esc(st.text)}</span>` : ""}
              ${clickable ? SVG.chevronRight : ""}
            </${tag}>`;
        })
        .join("");
      return `
        <div class="gc-system-row gc-system-flat-row" id="${esc(rowDomId)}" data-msg-id="${esc(item.id)}">
          <div class="gc-alloc-flat is-batch-done">
            <div class="gc-alloc-flat-head">
              <span class="wl-flat-lead-icon" aria-hidden="true">${failed > 0 ? SVG.x : SVG.check}</span>
              <span class="gc-alloc-flat-title">${esc(meta.title || item.text || "并行批次已汇总")}</span>
              <span class="gc-alloc-flat-meta">· ${esc(summaryPill)}</span>
            </div>
            ${flatWorkerRows ? `<div class="gc-alloc-flat-list">${flatWorkerRows}</div>` : ""}
          </div>
        </div>`;
    }
    const chipsHtml = workers
      .map((w) => {
        const st = allocStatusBadge(w.status);
        const liveM = w.memberId ? memberById.get(w.memberId) : null;
        const clickable = Boolean(w.memberId && liveM);
        return `
          <button type="button" class="gc-batch-worker-chip ${st.cls}" ${clickable ? `data-focus-member="${esc(w.memberId)}" title="定位到 ${esc(w.label)}"` : "disabled"}>
            <span class="status-dot ${st.dot}"></span>
            <span>${esc(w.label)}</span>
            ${w.specialty ? `<span class="gc-batch-worker-spec">${esc(w.specialty)}</span>` : ""}
          </button>`;
      })
      .join("");
    return `
      <div class="gc-system-row gc-system-card-row" id="${esc(rowDomId)}" data-msg-id="${esc(item.id)}">
        <div class="gc-alloc-card is-batch-done">
          <div class="gc-alloc-head">
            <span class="gc-alloc-icon">${failed > 0 ? SVG.x : SVG.check}</span>
            <span class="gc-alloc-title">${esc(meta.title || item.text || "并行批次已汇总")}</span>
            <span class="gc-alloc-pill ${statusCls}">${esc(summaryPill)}</span>
          </div>
          ${chipsHtml ? `<div class="gc-batch-worker-chips">${chipsHtml}</div>` : ""}
        </div>
      </div>`;
  }

  if ((evType === "team_allocated" || evType === "member_spawned") && Array.isArray(meta.workers) && meta.workers.length) {
    return `
      <div class="gc-system-row ${flat ? "gc-system-flat-row" : "gc-system-card-row"}" id="${esc(rowDomId)}" data-msg-id="${esc(item.id)}">
        ${renderAllocationCardHtml(
          chat,
          {
            ok: true,
            planTitle: meta.title || item.text || "动态角色分配",
            reason: meta.reason || "",
            batchId: meta.batchId || "",
            allocations: meta.workers.map((w) => ({
              taskId: w.taskId || "",
              memberId: w.memberId || "",
              label: w.label || "",
              role: w.role || "dev",
              specialty: w.specialty || "",
              ownedPaths: w.ownedPaths || [],
              taskSummary: w.taskSummary || w.currentTask || "",
              mode: w.mode || "spawned",
            })),
          },
          memberById,
          { flat },
        )}
      </div>`;
  }

  if (evType === "member_retired") {
    const role = meta.role || "dev";
    const retiredText = `已回收移出${meta.reason ? ` · ${meta.reason}` : ""}`;
    const isExpanded = Boolean(state.chatSystemPillExpandState.get(chat.id)?.get(item.id));
    return `
      <div class="gc-system-row" id="${esc(rowDomId)}" data-msg-id="${esc(item.id)}">
        <div class="gc-system-pill level-info is-retired${isExpanded ? " is-expanded is-expandable" : ""}" data-sys-pill="${esc(item.id)}" title="${esc(`${meta.memberLabel || "角色"} ${retiredText}`)}">
          <span class="gc-system-icon" aria-hidden="true">${SVG.sysInfo}</span>
          <span class="gc-role-badge gc-role-${esc(role)}">${esc(meta.memberLabel || "角色")}</span>
          <span class="gc-system-text">${esc(retiredText)}</span>
        </div>
      </div>`;
  }

  const rawText = String(item.text || "").trim();
  if (/^已创建协作对话/.test(rawText)) {
    return `
      <div class="gc-system-row gc-system-created-row" id="${esc(rowDomId)}" data-msg-id="${esc(item.id)}">
        <span class="gc-system-quiet-note">${esc(rawText)}</span>
      </div>`;
  }

  const level = item.level || "info";
  const formatted = formatSystemTimelineText(rawText);
  const isExpanded = Boolean(state.chatSystemPillExpandState.get(chat.id)?.get(item.id));
  const shownText = isExpanded ? formatted.full : formatted.text;
  const extraAttrs = formatted.simplified
    ? ` data-sys-short="${esc(formatted.text)}" data-sys-full="${esc(formatted.full)}"`
    : "";

  return `
    <div class="gc-system-row" id="${esc(rowDomId)}" data-msg-id="${esc(item.id)}">
      <div class="gc-system-pill level-${esc(level)}${formatted.simplified || isExpanded ? " is-expandable" : ""}${isExpanded ? " is-expanded" : ""}" data-sys-pill="${esc(item.id)}"${extraAttrs} title="${esc(formatted.full)}">
        <span class="gc-system-icon" aria-hidden="true">${systemPillIconHtml(level)}</span>
        <span class="gc-system-text">${esc(shownText)}</span>
      </div>
    </div>`;
}

function shouldShowRoleBadge(sender) {
  if (!sender) return false;
  const tag = String(sender.roleTag || "").trim();
  const label = String(sender.label || "").trim();
  if (!tag) return false;
  if (tag === label) return false;
  if (label.startsWith(`${tag}·`) || label.startsWith(`${tag}-`) || label.startsWith(`${tag} `) || label.startsWith(`${tag}(`) || label.startsWith(`${tag}（`)) {
    return false;
  }
  return true;
}

function aggregateWorkLogMeta(item) {
  const entries = Array.isArray(item?.workLog) ? item.workLog.filter(Boolean) : [];
  let thinkCount = 0;
  let toolCount = 0;
  let added = 0;
  let removed = 0;
  for (const e of entries) {
    if (e.kind === "thinking") thinkCount++;
    else if (e.kind === "tool") toolCount++;
    if (e.diffStats) {
      added += Number(e.diffStats.added || 0);
      removed += Number(e.diffStats.removed || 0);
    }
  }
  const metaDiff = item?.meta?.diffStats;
  const diffStats =
    metaDiff && (Number(metaDiff.added || 0) > 0 || Number(metaDiff.removed || 0) > 0)
      ? metaDiff
      : added > 0 || removed > 0
        ? { added, removed }
        : null;
  return {
    thinkCount,
    toolCount,
    totalSteps: entries.length,
    diffStats,
  };
}

function renderSystemGroupHtml(chat, run, memberById, { msgIdPrefix = "gc-msg-", flat = false } = {}) {
  const firstId = run[0]?.id || "group";
  const groupKey = `${msgIdPrefix === "gc-msg-" ? "sys" : "role-sys"}:${firstId}`;
  const expanded = Boolean(state.chatSystemGroupExpandState.get(chat.id)?.get(groupKey));
  const hasError = run.some((x) => x.level === "error");

  const last = run[run.length - 1];
  const latestHintRaw = last?.meta?.title || last?.text || "";
  const latestHint = formatSystemTimelineText(latestHintRaw).text.slice(0, 56);
  const itemsHtml = run.map((sysItem) => renderSystemTimelineItemHtml(chat, sysItem, memberById, { msgIdPrefix, flat })).join("");

  return `
    <div class="gc-sys-group ${expanded ? "is-expanded" : ""}" data-sys-group="${esc(groupKey)}">
      <div class="gc-sys-group-head">
        <button type="button" class="gc-sys-group-toggle${hasError ? " is-error" : ""}" data-toggle-sys-group="${esc(groupKey)}" aria-expanded="${expanded ? "true" : "false"}">
          <span class="gc-system-icon" aria-hidden="true">${hasError ? SVG.sysError : SVG.sysInfo}</span>
          <span class="gc-sys-group-count">${run.length} 条协作动态</span>
          ${latestHint ? `<span class="gc-sys-group-hint">${esc(latestHint)}</span>` : ""}
          <span class="gc-sys-group-action" data-sys-group-action>${expanded ? "收起" : "展开"}</span>
          ${SVG.chevronDown}
        </button>
      </div>
      <div class="gc-sys-group-body">${itemsHtml}</div>
    </div>`;
}

function renderCollapsibleProseHtml({ msgId, innerHtml, defaultExpanded = false, threshold = 410, clamp = 360 }) {
  return `
    <div class="gc-prose-wrap" data-prose-wrap="${esc(msgId)}" data-prose-default-expanded="${defaultExpanded ? "1" : "0"}" data-prose-threshold="${threshold}" data-prose-clamp="${clamp}">
      <div class="gc-prose-inner">
        ${innerHtml}
        <div class="gc-prose-fade" aria-hidden="true"></div>
      </div>
      <div class="gc-prose-toggle-row">
        <button type="button" class="gc-prose-toggle-btn" data-toggle-prose="${esc(msgId)}">
          <span data-prose-toggle-label>展开全文</span>
          ${SVG.chevronDown}
        </button>
      </div>
    </div>`;
}

const _workerCardLazyStore = typeof Map === "function" ? new Map() : null;
const _WORKER_CARD_LAZY_MAX = 600;

function _workerCardLazySet(key, payload) {
  if (!_workerCardLazyStore) return;
  if (_workerCardLazyStore.has(key)) _workerCardLazyStore.delete(key);
  _workerCardLazyStore.set(key, payload);
  if (_workerCardLazyStore.size > _WORKER_CARD_LAZY_MAX) {
    const oldest = _workerCardLazyStore.keys().next().value;
    if (oldest !== undefined) _workerCardLazyStore.delete(oldest);
  }
}

function purgeWorkerCardLazyCacheForChat(chatId) {
  if (!_workerCardLazyStore || !chatId) return;
  const prefix = `${chatId}:`;
  for (const k of _workerCardLazyStore.keys()) {
    if (String(k).startsWith(prefix)) _workerCardLazyStore.delete(k);
  }
}

function renderWorkerCardBodyHtml({
  chat,
  item,
  sender,
  role,
  memberById,
  workLogHtml,
  actionsHtml,
  quoteHtml,
  mentionBtn,
  sendChannelBtn,
  snippet,
  wlMeta,
}) {
  const resolvedWorkLogHtml =
    workLogHtml !== undefined
      ? workLogHtml
      : Array.isArray(item.workLog) && item.workLog.length
        ? renderWorkLogGroup(item.workLog, {
            groupId: `chat:${chat.id}:${item.id}`,
            diffStats: wlMeta?.diffStats || null,
            totalDurationMs: item.meta?.elapsedMs || 0,
            hideDuration: Boolean(item.meta?.elapsedMs),
            compactDefault: !state.expandTraces,
          })
        : "";
  const resolvedActionsHtml =
    actionsHtml !== undefined
      ? actionsHtml
      : renderMemberActionsHtml(
          chat,
          item,
          memberById || new Map((chat.members || []).map((m) => [m.id, m])),
        );
  const matchedCp = typeof findCheckpointForMessage === "function" ? findCheckpointForMessage(chat, item.id) : null;
  const rewindBtnHtml = matchedCp
    ? `<button type="button" class="gc-act-btn" data-rewind-cp-id="${esc(matchedCp.id)}" title="回滚代码到此轮快照">${SVG.rewind}<span>回滚到此轮</span></button>`
    : "";
  return `
          <div class="gc-worker-body-actions">
            ${mentionBtn}
            <button type="button" class="gc-act-btn" data-quote-id="${esc(item.id)}" data-quote-author="${esc(sender.label)}" data-quote-role="${esc(role)}" data-quote-sender-id="${esc(sender.memberId)}" data-quote-snippet="${esc(snippet)}" title="引用回复">${SVG.reply}<span>引用</span></button>
            <button type="button" class="gc-act-btn" data-fork-msg-id="${esc(item.id)}" title="从此轮分叉创建新对话">${SVG.fork}<span>分叉</span></button>
            ${rewindBtnHtml}
            ${sendChannelBtn}
          </div>
          ${quoteHtml}
          ${resolvedWorkLogHtml}
          <div class="prose">${renderSafeMarkdown(item.text)}</div>
          ${resolvedActionsHtml}
          <div class="gc-worker-body-footer">
            <button type="button" class="gc-worker-collapse-footer-btn" data-worker-card-trigger="${esc(item.id)}" data-worker-toggle-btn>
              <span>收起全文</span>
              ${SVG.chevronDown}
            </button>
          </div>`;
}

function hydrateWorkerCardBody(cardEl, chatId) {
  if (!cardEl) return;
  const bodyEl = cardEl.querySelector(".gc-worker-card-body[data-worker-body-lazy]");
  if (!bodyEl) return;
  const lazyKey = bodyEl.getAttribute("data-worker-body-lazy") || "";
  bodyEl.removeAttribute("data-worker-body-lazy");
  let payload = _workerCardLazyStore?.get(lazyKey) || null;
  let latestChat = state.chats.find((c) => c.id === (chatId || payload?.chatId)) || payload?.chat || null;
  if (!payload && latestChat) {
    const msgId = cardEl.getAttribute("data-worker-card") || "";
    const item = (latestChat.timeline || []).find((ev) => ev && ev.id === msgId);
    if (item) {
      const sender = item.sender || { memberId: "", role: "custom", label: "成员", roleTag: "成员" };
      const role = sender.role || "custom";
      const memberByIdTmp = new Map((latestChat.members || []).map((m) => [m.id, m]));
      const isOnline = Boolean(sender.memberId && memberByIdTmp.has(sender.memberId));
      const quoteHtml = item.replyTo
        ? `<button type="button" class="gc-quote-block" data-scroll-msg="${esc(item.replyTo.id || "")}">
             <span class="gc-quote-author">${esc(item.replyTo.author || "消息")}</span>
             <span class="gc-quote-snippet">${esc(item.replyTo.snippet || "")}</span>
           </button>`
        : "";
      const snippet = String(item.text || "").replace(/\s+/g, " ").trim().slice(0, 140);
      const mentionBtn = isOnline
        ? `<button type="button" class="gc-act-btn" data-mention-id="${esc(sender.memberId)}" data-mention-label="${esc(sender.label)}" title="@${esc(sender.label)}">@他</button>`
        : "";
      const sendChannelBtn = getLinkedSession(latestChat)?.sessionId
        ? `<button type="button" class="gc-act-btn" data-prefill-channel="${esc(String(item.text || "").slice(0, 1500))}" title="将此消息回发到关联外部会话">回发通道</button>`
        : "";
      payload = {
        chatId: latestChat.id,
        chat: latestChat,
        item,
        sender,
        role,
        quoteHtml,
        mentionBtn,
        sendChannelBtn,
        snippet,
        wlMeta: aggregateWorkLogMeta(item),
      };
    }
  }
  if (!payload) return;
  const memberById = new Map((latestChat?.members || []).map((m) => [m.id, m]));
  bodyEl.innerHTML = renderWorkerCardBodyHtml({
    ...payload,
    chat: latestChat || payload.chat,
    memberById,
  });
  bindWorkLogInteractions(bodyEl);
  bindImagePreviewClicks(bodyEl);
  bindChatRefClicks(bodyEl);
  hydrateMermaidInContainer(bodyEl);
  if (latestChat?.id) {
    bindWorkbenchChatLinks(bodyEl, latestChat.id);
    bindCollabMemberDrawer(bodyEl, latestChat);
  }
}

function syncNextStepButtonsInContainer(root, chatId) {
  if (!root || !chatId) return;
  const runningKey = state.chatNextStepRunning.get(chatId) || "";
  const executedSet = state.chatNextStepExecuted.get(chatId) || null;
  const makeKey = window.WorkbenchNextSteps?.makeStepKey;
  root.querySelectorAll(".gc-next-step-btn[data-next-step-exec]").forEach((btn) => {
    const msgId = String(btn.getAttribute("data-msg-id") || "").trim();
    const stepId = String(btn.getAttribute("data-step-id") || "").trim();
    const key = typeof makeKey === "function" ? makeKey(msgId, stepId) : `${msgId}:${stepId}`;
    const isRunning = Boolean(runningKey && runningKey === key);
    const isExecuted = Boolean(executedSet && executedSet.has(key));
    btn.classList.toggle("is-running", isRunning);
    btn.classList.toggle("is-executed", isExecuted);
    btn.disabled = isRunning;
    if (isRunning) {
      btn.setAttribute("aria-busy", "true");
    } else {
      btn.removeAttribute("aria-busy");
    }
    let statusEl = btn.querySelector(".gc-next-step-status");
    if (isRunning) {
      if (!statusEl) {
        statusEl = document.createElement("span");
        statusEl.className = "gc-next-step-status";
        statusEl.setAttribute("aria-live", "polite");
        statusEl.textContent = "执行中…";
        btn.appendChild(statusEl);
      }
    } else if (statusEl) {
      statusEl.remove();
    }
  });
}

function syncNextStepButtonsForChat(chatId, extraRoot = null) {
  if (!chatId) return;
  const roots = new Set();
  if (extraRoot) roots.add(extraRoot);
  const primary = document.getElementById("primaryPane");
  const secondary = document.getElementById("secondaryPane");
  if (primary && primary._gcRenderMeta?.chatId === chatId) roots.add(primary);
  if (secondary && secondary._gcRenderMeta?.chatId === chatId) roots.add(secondary);
  for (const root of roots) {
    syncNextStepButtonsInContainer(root, chatId);
  }
}

function renderWorkerSummaryCardHtml(
  chat,
  item,
  {
    sender,
    liveMember,
    isOnline,
    isBusy,
    members,
    memberById,
    workLogHtml,
    actionsHtml,
    quoteHtml,
    subtitleHtml,
    retryBtnHtml = "",
    mentionBtn,
    sendChannelBtn,
    snippet,
    wlMeta,
    expanded = false,
    nextStepsHtml = "",
  },
) {
  const role = sender.role || "custom";
  const senderSpecialty = sender.specialty || liveMember?.specialty || "";
  const senderInstIdx = liveMember ? getMemberInstanceBadge(liveMember, members) : "";
  const senderTip = liveMember ? getMemberTooltip(liveMember) : senderSpecialty;
  const showBadge = shouldShowRoleBadge(sender);
  const summaryText = extractPlainSummaryText(item.text, { actions: item.actions, workLog: item.workLog });

  let stepPillHtml = "";
  if (wlMeta.totalSteps > 0) {
    const stepText = wlMeta.toolCount > 0 ? `${wlMeta.toolCount} 步工具` : `${wlMeta.thinkCount} 次思考`;
    const stepTip = [
      wlMeta.thinkCount > 0 ? `思考 ${wlMeta.thinkCount} 次` : "",
      wlMeta.toolCount > 0 ? `工具 ${wlMeta.toolCount} 次` : "",
    ]
      .filter(Boolean)
      .join(" · ");
    stepPillHtml = `<span class="gc-worker-meta-pill" title="${esc(stepTip)}">${wlMeta.toolCount > 0 ? SVG.tool : SVG.brain}<span>${esc(stepText)}</span></span>`;
  }
  const elapsedPillHtml = item.meta?.elapsedMs
    ? `<span class="gc-worker-meta-pill mono">${esc(fmtDuration(item.meta.elapsedMs))}</span>`
    : "";
  const diffHtml = renderDiffStatHtml(wlMeta.diffStats);

  let bodySlotHtml = "";
  const lazyKey = `${chat.id}:${item.id}`;
  if (!expanded && _workerCardLazyStore) {
    _workerCardLazySet(lazyKey, {
      chatId: chat.id,
      chat,
      item,
      sender,
      role,
      quoteHtml,
      mentionBtn,
      sendChannelBtn,
      snippet,
      wlMeta,
    });
    bodySlotHtml = `<div class="gc-worker-card-body" data-worker-body-lazy="${esc(lazyKey)}"></div>`;
  } else {
    bodySlotHtml = `<div class="gc-worker-card-body">${renderWorkerCardBodyHtml({
      chat,
      item,
      sender,
      role,
      memberById,
      workLogHtml,
      actionsHtml,
      quoteHtml,
      mentionBtn,
      sendChannelBtn,
      snippet,
      wlMeta,
    })}</div>`;
  }

  return `
    <article class="gc-row gc-row-worker-card ${item.level === "error" ? "gc-level-error" : ""}" id="gc-msg-${esc(item.id)}" data-msg-id="${esc(item.id)}" data-sender-member-id="${esc(sender.memberId || "")}" data-role="${esc(role)}">
      <div class="gc-msg-col">
        <div class="gc-worker-card ${expanded ? "is-expanded" : ""} ${item.level === "error" ? "is-error" : ""} ${item.level === "warn" ? "is-warn" : ""}" data-worker-card="${esc(item.id)}" data-role="${esc(role)}">
          <div class="gc-worker-card-head" data-worker-card-trigger="${esc(item.id)}">
            ${renderRoleAvatar(role, {
              size: "sm",
              label: sender.label,
              busy: isBusy,
              clickable: isOnline,
              memberId: sender.memberId,
              instanceBadge: senderInstIdx,
              title: senderTip,
            })}
            <div class="gc-worker-head-main">
              <div class="gc-worker-head-top">
                ${
                  isOnline
                    ? `<button type="button" class="gc-sender-name clickable" data-mention-id="${esc(sender.memberId)}" data-mention-label="${esc(sender.label)}" title="${esc(senderTip || `点击 @${sender.label}`)}">${esc(sender.label)}</button>`
                    : `<span class="gc-sender-name" title="${esc(senderTip)}">${esc(sender.label)}</span>`
                }
                ${showBadge ? `<span class="gc-role-badge gc-role-${esc(role)}">${esc(sender.roleTag)}</span>` : ""}
                ${subtitleHtml}
                ${retryBtnHtml}
                ${stepPillHtml}
                ${elapsedPillHtml}
                ${diffHtml}
                <span class="gc-msg-time" title="${esc(fmtTime(item.ts))}">${fmtTimeShort(item.ts)}</span>
              </div>
            </div>
            <button type="button" class="gc-worker-toggle-btn" data-worker-toggle-btn aria-expanded="${expanded ? "true" : "false"}">
              <span data-worker-toggle-label>${expanded ? "收起全文" : "展开全文"}</span>
              ${SVG.chevronDown}
            </button>
          </div>
          <div class="gc-worker-card-preview" data-worker-card-trigger="${esc(item.id)}">${esc(summaryText)}</div>
          ${bodySlotHtml}
        </div>
        ${nextStepsHtml}
      </div>
    </article>`;
}

function setWorkerCardExpanded(cardEl, chatId, expanded, { persist = true } = {}) {
  if (!cardEl) return;
  const msgId = cardEl.getAttribute("data-worker-card") || "";
  if (expanded) {
    hydrateWorkerCardBody(cardEl, chatId);
  }
  cardEl.classList.toggle("is-expanded", Boolean(expanded));
  const toggleBtn = cardEl.querySelector(".gc-worker-toggle-btn");
  if (toggleBtn) toggleBtn.setAttribute("aria-expanded", expanded ? "true" : "false");
  const labelEl = cardEl.querySelector("[data-worker-toggle-label]");
  if (labelEl) labelEl.textContent = expanded ? "收起全文" : "展开全文";
  if (persist && chatId && msgId) {
    getChatStateMap(state.chatWorkerExpandState, chatId).set(msgId, Boolean(expanded));
  }
  if (persist) {
    const row = cardEl.closest?.(".gc-row");
    const rawH = row ? Number(row.getBoundingClientRect?.().height || row.offsetHeight || 0) : 0;
    const h = Math.round(rawH * 100) / 100;
    if (row && h > 0) {
      row.style?.setProperty?.("contain-intrinsic-size", `auto ${Math.max(24, h)}px`);
    }
  }
}

function setSysGroupExpanded(groupEl, chatId, expanded, { persist = true } = {}) {
  if (!groupEl) return;
  const groupKey = groupEl.getAttribute("data-sys-group") || "";
  groupEl.classList.toggle("is-expanded", Boolean(expanded));
  const btn = groupEl.querySelector("[data-toggle-sys-group]");
  if (btn) btn.setAttribute("aria-expanded", expanded ? "true" : "false");
  const actEl = groupEl.querySelector("[data-sys-group-action]");
  if (actEl) actEl.textContent = expanded ? "收起" : "展开";
  if (persist && chatId && groupKey) {
    getChatStateMap(state.chatSystemGroupExpandState, chatId).set(groupKey, Boolean(expanded));
  }
  if (expanded) {
    hydrateSystemPills(groupEl, chatId);
  }
}

function hydrateSystemPills(rootEl, chatId) {
  if (!rootEl) return;
  const pills = rootEl.querySelectorAll("[data-sys-pill]");
  if (!pills.length) return;
  // Phase 1 (Batch Read): measure all pills before mutating any attributes/classes
  const measurements = [];
  for (let i = 0; i < pills.length; i++) {
    const pill = pills[i];
    const textEl = pill.querySelector(".gc-system-text");
    if (!textEl) continue;
    const hasFull = pill.hasAttribute("data-sys-full");
    const isExpanded = pill.classList.contains("is-expanded");
    const isOverflowing = !isExpanded && textEl.clientWidth > 0 && textEl.scrollWidth > textEl.clientWidth + 1;
    measurements.push({ pill, isExpanded, expandable: isExpanded || hasFull || isOverflowing });
  }
  // Phase 2 (Batch Write): apply classes & aria attributes without interleaving layout reads
  for (let i = 0; i < measurements.length; i++) {
    const { pill, isExpanded, expandable } = measurements[i];
    pill.classList.toggle("is-expandable", expandable);
    if (expandable) {
      pill.setAttribute("role", "button");
      pill.setAttribute("tabindex", "0");
      pill.setAttribute("aria-expanded", isExpanded ? "true" : "false");
    } else {
      pill.removeAttribute("role");
      pill.removeAttribute("tabindex");
      pill.removeAttribute("aria-expanded");
    }
  }
}

function setProseWrapExpanded(wrapEl, chatId, expanded, { persist = true } = {}) {
  if (!wrapEl) return;
  const msgId = wrapEl.getAttribute("data-prose-wrap") || "";
  wrapEl.classList.toggle("is-collapsed", !expanded);
  const labelEl = wrapEl.querySelector("[data-prose-toggle-label]");
  if (labelEl) labelEl.textContent = expanded ? "收起全文" : "展开全文";
  if (persist && chatId && msgId) {
    getChatStateMap(state.chatLongMsgExpandState, chatId).set(msgId, Boolean(expanded));
  }
  if (persist) {
    const row = wrapEl.closest?.(".gc-row");
    const rawH = row ? Number(row.getBoundingClientRect?.().height || row.offsetHeight || 0) : 0;
    const h = Math.round(rawH * 100) / 100;
    if (row && h > 0) {
      row.style?.setProperty?.("contain-intrinsic-size", `auto ${Math.max(24, h)}px`);
    }
  }
}

function hydrateCollapsibleProse(rootEl, chatId, { forceRemeasure = false, colWidth = 0 } = {}) {
  if (!rootEl) return;
  const wraps = rootEl.querySelectorAll ? [...rootEl.querySelectorAll("[data-prose-wrap]")] : [];
  const workerRows = [];
  if (rootEl.matches?.(".gc-row-worker-card")) workerRows.push(rootEl);
  if (rootEl.querySelectorAll) {
    const nestedWorkers = rootEl.querySelectorAll(".gc-row-worker-card");
    for (let i = 0; i < nestedWorkers.length; i++) workerRows.push(nestedWorkers[i]);
  }
  if (!wraps.length && !workerRows.length) return;
  const overrideMap = chatId ? state.chatLongMsgExpandState.get(chatId) : null;
  const widthKey = colWidth > 0 ? String(Math.round(colWidth)) : "";
  const candidates = [];
  const workerCandidates = [];

  // Phase 1 (Batch Write): reset collapse & content-visibility only on rows needing measurement
  for (let i = 0; i < wraps.length; i++) {
    const wrap = wraps[i];
    if (!forceRemeasure && widthKey && wrap.dataset?.measuredWidth === widthKey) continue;
    const inner = wrap.querySelector(".gc-prose-inner");
    if (!inner) continue;
    const row = wrap.closest(".gc-row");
    // Temporarily disable content-visibility skip while measuring exact scrollHeight & row height
    if (row && row.hasAttribute("data-prose-hydrated")) {
      row.removeAttribute("data-prose-hydrated");
    }
    row?.style?.removeProperty?.("contain-intrinsic-size");
    wrap.classList.remove("is-collapsible", "is-collapsed");
    candidates.push({
      wrap,
      inner,
      row,
      msgId: wrap.getAttribute("data-prose-wrap") || "",
      threshold: Number(wrap.getAttribute("data-prose-threshold") || 410),
      clamp: Number(wrap.getAttribute("data-prose-clamp") || 360),
      defaultExpanded: wrap.getAttribute("data-prose-default-expanded") === "1",
      naturalHeight: 0,
      rowHeight: 0,
    });
  }
  for (let i = 0; i < workerRows.length; i++) {
    const row = workerRows[i];
    if (!forceRemeasure && widthKey && row.dataset?.measuredWidth === widthKey) continue;
    if (row.hasAttribute("data-prose-hydrated")) {
      row.removeAttribute("data-prose-hydrated");
    }
    row.style?.removeProperty?.("contain-intrinsic-size");
    workerCandidates.push({ row, rowHeight: 0 });
  }
  if (!candidates.length && !workerCandidates.length) return;

  // Phase 2 (Single Batched Read): measure natural prose heights & uncollapsed row heights
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    c.naturalHeight = c.inner.scrollHeight;
    if (c.row) {
      const rawH = Number(c.row.getBoundingClientRect?.().height || c.row.offsetHeight || 0);
      c.rowHeight = Math.round(rawH * 100) / 100;
    }
  }
  for (let i = 0; i < workerCandidates.length; i++) {
    const w = workerCandidates[i];
    const rawH = Number(w.row.getBoundingClientRect?.().height || w.row.offsetHeight || 0);
    w.rowHeight = Math.round(rawH * 100) / 100;
  }

  // Phase 3 (Batch Write): apply collapse classes before enabling content-visibility
  const remeasureCandidates = [];
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (widthKey && c.wrap.dataset) c.wrap.dataset.measuredWidth = widthKey;
    if (c.naturalHeight > c.threshold) {
      c.wrap.classList.add("is-collapsible");
      c.wrap.style?.setProperty?.("--gc-clamp-h", `${c.clamp}px`);
      const hasOverride = overrideMap && c.msgId && overrideMap.has(c.msgId);
      const expanded = hasOverride ? Boolean(overrideMap.get(c.msgId)) : c.defaultExpanded;
      setProseWrapExpanded(c.wrap, chatId, expanded, { persist: false });
      // Both collapsed (clamped) and expanded (+toggle footer bar) rows change height after .is-collapsible
      if (c.row) remeasureCandidates.push(c);
    }
  }

  // Phase 4 (Optional Batched Read): re-measure rows whose height changed after adding .is-collapsible
  for (let i = 0; i < remeasureCandidates.length; i++) {
    const c = remeasureCandidates[i];
    const rawH = Number(c.row.getBoundingClientRect?.().height || c.row.offsetHeight || 0);
    const updatedH = Math.round(rawH * 100) / 100;
    if (updatedH > 0) c.rowHeight = updatedH;
  }

  // Phase 5 (Batch Write): lock exact contain-intrinsic-size BEFORE content-visibility:auto activates,
  // preventing offscreen rows from collapsing to the 96px CSS fallback and breaking scrollHeight/scrollTop.
  for (let i = 0; i < candidates.length; i++) {
    const c = candidates[i];
    if (!c.row) continue;
    if (c.rowHeight > 0) {
      c.row.style?.setProperty?.("contain-intrinsic-size", `auto ${Math.max(24, c.rowHeight)}px`);
    }
    c.row.setAttribute("data-prose-hydrated", "1");
  }
  for (let i = 0; i < workerCandidates.length; i++) {
    const w = workerCandidates[i];
    if (widthKey && w.row.dataset) w.row.dataset.measuredWidth = widthKey;
    if (w.rowHeight > 0) {
      w.row.style?.setProperty?.("contain-intrinsic-size", `auto ${Math.max(24, w.rowHeight)}px`);
    }
    w.row.setAttribute("data-prose-hydrated", "1");
  }
}

function closeAllTopbarMoreMenus({ exceptWrap = null, restoreFocus = false } = {}) {
  let closedAny = false;
  document.querySelectorAll("[data-topbar-more-wrap]").forEach((wrap) => {
    if (exceptWrap && wrap === exceptWrap) return;
    const menu = wrap.querySelector("[data-topbar-more-menu]");
    if (!menu || menu.classList.contains("hidden")) return;
    menu.classList.add("hidden");
    const btn = wrap.querySelector("[data-topbar-more-btn]");
    btn?.classList.remove("active");
    btn?.setAttribute("aria-expanded", "false");
    if (restoreFocus) btn?.focus();
    closedAny = true;
  });
  document.querySelectorAll("[data-ws-popover-wrap]").forEach((wrap) => {
    if (exceptWrap && wrap === exceptWrap) return;
    const pop = wrap.querySelector("[data-ws-popover]");
    if (!pop || pop.classList.contains("hidden")) return;
    pop.classList.add("hidden");
    const btn = wrap.querySelector("[data-ws-popover-btn]");
    btn?.setAttribute("aria-expanded", "false");
    if (restoreFocus) btn?.focus();
    closedAny = true;
  });
  return closedAny;
}

function observeCollabProseResize(container, chatId) {
  if (typeof container?._gcProseResizeCleanup === "function") {
    container._gcProseResizeCleanup();
    container._gcProseResizeCleanup = null;
  }
  const colEl = container?.querySelector(".gc-column");
  if (!colEl) return;

  let lastWidth = Math.round(colEl.getBoundingClientRect().width || 0);
  let timer = null;
  const runRehydrate = () => {
    timer = null;
    if (!container.isConnected || !colEl.isConnected) {
      cleanup();
      return;
    }
    const nextWidth = Math.round(colEl.getBoundingClientRect().width || 0);
    if (!nextWidth || Math.abs(nextWidth - lastWidth) < 8) return;
    lastWidth = nextWidth;
    const scroller = container.querySelector("[data-timeline-scroll]");
    let beforeSnap = null;
    if (
      scroller &&
      scroller.getAttribute?.("data-timeline-ready") !== "0" &&
      scroller.getAttribute?.("data-timeline-restored") !== "0"
    ) {
      const sh = Number(scroller.scrollHeight) || 0;
      const st = Number(scroller.scrollTop) || 0;
      const ch = Number(scroller.clientHeight) || 0;
      const wasAtBottom = sh - st - ch < 80;
      const anchor =
        !wasAtBottom && typeof captureTimelineAnchor === "function"
          ? captureTimelineAnchor(scroller)
          : { anchorId: "", anchorOffset: 0 };
      beforeSnap = {
        scrollTop: st,
        wasAtBottom,
        scrollHeight: sh,
        anchorId: anchor.anchorId,
        anchorOffset: anchor.anchorOffset,
      };
    }
    hydrateCollapsibleProse(container, chatId, { forceRemeasure: true, colWidth: nextWidth });
    hydrateSystemPills(container, chatId);
    syncExpandAllButton(container);
    if (scroller && beforeSnap && typeof applyTimelineScrollPosition === "function") {
      applyTimelineScrollPosition(scroller, beforeSnap);
      if (typeof saveTimelineScrollState === "function") {
        saveTimelineScrollState(container);
      }
    }
  };
  const schedule = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(runRehydrate, 120);
  };

  let ro = null;
  let onWinResize = null;
  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (ro) {
      try { ro.disconnect(); } catch {}
      ro = null;
    }
    if (onWinResize) {
      window.removeEventListener("resize", onWinResize);
      onWinResize = null;
    }
    if (container._gcProseResizeCleanup === cleanup) {
      container._gcProseResizeCleanup = null;
    }
  };

  if (typeof ResizeObserver === "function") {
    ro = new ResizeObserver((entries) => {
      const entry = entries[entries.length - 1];
      const w = Math.round(entry?.contentRect?.width || 0);
      if (w > 0 && Math.abs(w - lastWidth) >= 8) {
        schedule();
      }
    });
    ro.observe(colEl);
  } else {
    onWinResize = schedule;
    window.addEventListener("resize", onWinResize);
  }
  container._gcProseResizeCleanup = cleanup;
}

function syncExpandAllButton(rootEl) {
  if (!rootEl) return;
  const btn = rootEl.querySelector("[data-toggle-expand-all]");
  if (!btn) return;
  const workerCards = [...rootEl.querySelectorAll(".gc-worker-card")];
  const sysGroups = [...rootEl.querySelectorAll(".gc-sys-group")];
  const proseWraps = [...rootEl.querySelectorAll(".gc-prose-wrap.is-collapsible")];
  const total = workerCards.length + sysGroups.length + proseWraps.length;

  if (total === 0) {
    btn.classList.add("hidden");
    return;
  }
  btn.classList.remove("hidden");

  let collapsedCount = 0;
  for (const c of workerCards) {
    if (!c.classList.contains("is-expanded")) collapsedCount++;
  }
  for (const g of sysGroups) {
    if (!g.classList.contains("is-expanded")) collapsedCount++;
  }
  for (const p of proseWraps) {
    if (p.classList.contains("is-collapsed")) collapsedCount++;
  }

  const nextAction = collapsedCount > 0 ? "expand" : "collapse";
  btn.setAttribute("data-expand-all-action", nextAction);
  btn.innerHTML =
    nextAction === "expand"
      ? `${SVG.expand}<span>全部展开</span>`
      : `${SVG.shrink}<span>全部收起</span>`;
  btn.title =
    nextAction === "expand"
      ? `展开当前对话中全部已折叠内容（${collapsedCount} 项）`
      : "收起当前对话中可折叠的执行卡片、系统动态与长正文";
}

function revealMessageElement(targetEl, chatId) {
  if (!targetEl) return;
  const sysGroup = targetEl.closest(".gc-sys-group");
  if (sysGroup && !sysGroup.classList.contains("is-expanded")) {
    setSysGroupExpanded(sysGroup, chatId, true, { persist: true });
  }
  const workerCard = targetEl.matches(".gc-worker-card")
    ? targetEl
    : targetEl.querySelector(".gc-worker-card") || targetEl.closest(".gc-worker-card");
  if (workerCard && !workerCard.classList.contains("is-expanded")) {
    setWorkerCardExpanded(workerCard, chatId, true, { persist: true });
  }
  const proseWrap = targetEl.matches(".gc-prose-wrap")
    ? targetEl
    : targetEl.querySelector(".gc-prose-wrap") || targetEl.closest(".gc-prose-wrap");
  if (proseWrap && proseWrap.classList.contains("is-collapsed")) {
    setProseWrapExpanded(proseWrap, chatId, true, { persist: true });
  }
  syncExpandAllButton(targetEl.closest(".gc-pane"));
}

function renderMemberActionsHtml(chat, item, memberById, { flat = false } = {}) {
  const actions = Array.isArray(item.actions) ? item.actions : [];
  if (!actions.length) return "";
  if (flat) {
    return `<div class="action-strip-list is-flat">
      ${actions
        .map((a) => {
          if (a.type === "allocate_roles" && Array.isArray(a.allocations) && a.allocations.length) {
            return renderAllocationCardHtml(chat, a, memberById, { flat: true });
          }
          const icon = a.ok
            ? `<span class="wl-flat-lead-icon" aria-hidden="true">${SVG.check}</span>`
            : `<span class="wl-flat-lead-icon is-err" aria-hidden="true">${SVG.x}</span>`;
          const isRoleAction = ["invite_role", "dismiss_role", "update_role"].includes(a.type);
          const liveTarget = isRoleAction && a.memberId ? memberById.get(a.memberId) : null;
          const tag = liveTarget ? "button" : "div";
          const focusAttr = liveTarget
            ? ` type="button" data-focus-member="${esc(a.memberId)}" title="点击在右侧角色抽屉查看 ${esc(liveTarget.label)}"`
            : "";
          return `
          <${tag} class="action-strip-flat${a.ok ? "" : " failed"}${liveTarget ? " clickable" : ""}"${focusAttr}>
            ${icon}
            <span class="action-strip-flat-label">${esc(a.label || a.type)}</span>
            ${a.summary ? `<span class="action-strip-flat-summary" title="${esc(a.summary)}">${esc(a.summary)}</span>` : ""}
            ${liveTarget ? SVG.chevronRight : ""}
          </${tag}>`;
        })
        .join("")}
    </div>`;
  }
  return `<div class="action-strip-list">
    ${actions
      .map((a) => {
        if (a.type === "allocate_roles" && Array.isArray(a.allocations) && a.allocations.length) {
          return renderAllocationCardHtml(chat, a, memberById);
        }
        const icon = a.ok
          ? `<span style="color:var(--green);display:flex">${SVG.check}</span>`
          : `<span style="color:var(--red-fg);display:flex">${SVG.x}</span>`;
        const isRoleAction = ["invite_role", "dismiss_role", "update_role"].includes(a.type);
        const liveTarget = isRoleAction && a.memberId ? memberById.get(a.memberId) : null;
        const focusAttr = liveTarget
          ? ` data-focus-member="${esc(a.memberId)}" title="点击定位到 ${esc(liveTarget.label)}"`
          : "";
        const specHtml = isRoleAction && a.specialty ? renderSpecialtyPillHtml(a.specialty, { compact: true }) : "";
        const goHtml = liveTarget ? `<span class="action-strip-go">定位 →</span>` : "";
        return `
        <div class="action-strip ${a.ok ? "" : "failed"}${liveTarget ? " clickable" : ""}"${focusAttr}>
          ${icon}
          <span class="action-strip-label">${esc(a.label || a.type)}</span>
          ${specHtml}
          <span class="action-strip-summary" title="${esc(a.summary || "")}">${esc(a.summary || "")}</span>
          ${goHtml}
        </div>`;
      })
      .join("")}
  </div>`;
}

function fmtGroupDividerTime(ts) {
  if (!ts) return "";
  const d = new Date(ts);
  const now = new Date();
  const hhmm = d.toLocaleTimeString("zh-CN", { hour12: false, hour: "2-digit", minute: "2-digit" });
  const sameDay =
    d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return hhmm;
  const yest = new Date(now);
  yest.setDate(now.getDate() - 1);
  const isYest =
    d.getFullYear() === yest.getFullYear() && d.getMonth() === yest.getMonth() && d.getDate() === yest.getDate();
  if (isYest) return `昨天 ${hhmm}`;
  return `${d.getMonth() + 1}月${d.getDate()}日 ${hhmm}`;
}

function escapeRegExpUi(str) {
  return String(str || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function renderOwnerGroupText(text, mentions = [], members = []) {
  const html = esc(text || "");
  const labels = [];
  const seen = new Set();
  for (const m of [...(mentions || []), ...(members || [])]) {
    if (m?.label && !seen.has(m.label)) {
      seen.add(m.label);
      labels.push(m.label);
    }
  }
  if (!labels.length) return html;
  labels.sort((a, b) => b.length - a.length);
  const pattern = labels.map((l) => escapeRegExpUi(esc(l))).join("|");
  const re = new RegExp(`@(?:${pattern})(?=$|[\\s,，。：:、!?！？;)）\\]])`, "g");
  return html.replace(re, (match) => `<span class="gc-mention-chip">${match}</span>`);
}

function collectChatMentionsFromInput(chat, text) {
  const clean = String(text || "");
  const members = chat.members || [];
  const selectedMap = state.chatSelectedMentions.get(chat.id) || new Map();
  const matched = [];
  const seen = new Set();

  const add = (m) => {
    if (!m || seen.has(m.id)) return;
    seen.add(m.id);
    matched.push({ memberId: m.id, role: m.role, label: m.label });
  };

  for (const [label, ref] of selectedMap.entries()) {
    if (clean.includes(`@${label}`)) {
      const live = members.find((m) => m.id === ref.memberId);
      if (live) add(live);
    }
  }

  const sorted = [...members].sort((a, b) => (b.label || "").length - (a.label || "").length);
  for (const m of sorted) {
    if (!m.label) continue;
    const re = new RegExp(`@${escapeRegExpUi(m.label)}(?=$|[\\s,，。：:、!?！？;)）\\]])`, "i");
    if (re.test(clean)) {
      add(m);
      continue;
    }
    if (m.role === "mr_review" && (m.mr?.mrId || m.peerMr?.mrId)) {
      const targetMrId = m.mr?.mrId || m.peerMr?.mrId;
      const shortRe = new RegExp(`@(?:mr\\s*)?!${escapeRegExpUi(targetMrId)}(?=$|[\\s,，。：:、!?！？;)）\\]])`, "i");
      if (shortRe.test(clean)) add(m);
    }
  }

  return matched;
}

function resolveOwnerTargetMembers(chat, text, replyToOverride = undefined) {
  const members = chat?.members || [];
  const mentions = collectChatMentionsFromInput(chat, text);
  if (mentions.length > 0) {
    return mentions
      .map((ref) => members.find((m) => m.id === ref.memberId))
      .filter(Boolean);
  }
  const rt = replyToOverride !== undefined ? replyToOverride : state.chatReplyTo.get(chat?.id);
  if (rt?.senderMemberId) {
    const quoted = members.find((m) => m.id === rt.senderMemberId);
    if (quoted) return [quoted];
  }
  const mod = members.find((m) => m.role === "moderator") || members[0];
  return mod ? [mod] : [];
}

function computeExplicitTargetHint(chat, text) {
  const mentions = collectChatMentionsFromInput(chat, text);
  if (!mentions.length) return null;
  const isNonDefault = mentions.length > 1 || mentions.some((m) => m.role && m.role !== "moderator");
  if (!isNonDefault) return null;
  return computeChatRoutePreview(chat, text);
}

function computeChatRoutePreview(chat, text) {
  const mentions = collectChatMentionsFromInput(chat, text);
  const members = chat.members || [];
  const targets = resolveOwnerTargetMembers(chat, text);
  const hasBusyTarget = targets.some((m) => m.engine !== "mr_gateway" && (m.runtime?.busy || m.runtime?.inTurn));
  const busySuffix = hasBusyTarget ? " · 运行中" : "";

  if (mentions.length > 0) {
    const uniq = [...new Set(mentions.map((m) => m.label))];
    if (mentions.length === 1 && targets.length === 1 && targets[0].engine === "mr_gateway") {
      return { mode: "mr", text: `经 @${uniq[0]} 发往评审群`, hasBusyTarget: false };
    }
    return {
      mode: mentions.length > 1 ? "multi" : mentions[0].role === "moderator" ? "master" : "subtask",
      text: (mentions.length > 1 ? `并行发给 ${uniq.join("、")}` : `直发给 @${uniq[0]}`) + busySuffix,
      hasBusyTarget,
    };
  }

  const rt = state.chatReplyTo.get(chat.id);
  if (rt?.senderMemberId && members.some((m) => m.id === rt.senderMemberId)) {
    const quotedTarget = members.find((m) => m.id === rt.senderMemberId);
    return {
      mode: quotedTarget?.engine === "mr_gateway" ? "mr" : "subtask",
      text: `回复 @${rt.author}${busySuffix}`,
      hasBusyTarget,
    };
  }

  const mod = members.find((m) => m.role === "moderator");
  return { mode: "master", text: `发给 ${mod?.label || "主管理"}${busySuffix}`, hasBusyTarget };
}

function detectChatMentionTrigger(chat, value, cursorPos) {
  const before = value.slice(0, cursorPos);
  const atIdx = before.lastIndexOf("@");
  if (atIdx < 0) return null;
  if (atIdx > 0 && !/[\s,，。：:、!?！？(（\n]/.test(before[atIdx - 1])) return null;
  const query = before.slice(atIdx + 1);
  if (query.includes("\n") || query.length > 36) return null;
  const lowerQuery = query.toLowerCase();
  for (const m of chat?.members || []) {
    const ml = String(m.label || "").toLowerCase();
    if (ml && (lowerQuery.startsWith(`${ml} `) || lowerQuery.startsWith(`${ml}\u3000`))) {
      return null;
    }
  }
  return { startIndex: atIdx, query };
}

function renderCollabMemberDrawerHtml(chat, { embedded = false } = {}) {
  const rawMembers = chat.members || [];
  const members = sortMembersForDisplay(rawMembers);
  const editingId = state.chatEditingMember.get(chat.id) || "";
  const devMembers = members.filter((m) => m.role === "dev");
  const stats = getChatTeamStats(chat);
  const idleDynamic = getIdleDynamicMembers(chat);
  const scalingEnabled = chat.scaling ? chat.scaling.enabled !== false : state.config?.collab?.dynamicScalingEnabled !== false;

  const teamSummaryHtml = `
    <div class="gc-team-summary-bar">
      <div class="gc-team-summary-stats">
        <span class="gc-team-stat-pill" title="群内研发实例数 / 自动分配上限">研发 ${stats.devCount}/${stats.maxDev}${stats.devBusy ? ` (${stats.devBusy}忙)` : ""}</span>
        <span class="gc-team-stat-pill" title="群内测试实例数 / 自动分配上限">测试 ${stats.qaCount}/${stats.maxQa}${stats.qaBusy ? ` (${stats.qaBusy}忙)` : ""}</span>
        <span class="gc-team-stat-pill" title="由主管理动态分配的角色总数 / 上限">动态 ${stats.dynamicCount}/${stats.maxTotalDynamic}</span>
      </div>
      <div class="gc-team-summary-controls">
        <label class="checkbox-inline gc-team-scaling-toggle" title="允许主管理在本群按工作量动态分配多个研发或测试并行协作">
          <input type="checkbox" data-toggle-chat-scaling ${scalingEnabled ? "checked" : ""} />
          <span>动态分工</span>
        </label>
        ${
          idleDynamic.length > 0
            ? `<button type="button" class="gc-drawer-mini-btn danger" data-cleanup-idle-members title="一键移出全部空闲的动态分配角色（不打断运行中角色）">清理空闲动态 (${idleDynamic.length})</button>`
            : ""
        }
      </div>
    </div>`;

  const renderCard = (m) => {
    const rt = m.runtime || {};
    const busy = Boolean(rt.busy);
    const isEditing = editingId === m.id;
    const isSubRole = Boolean(m.role && m.role !== "moderator");
    const instanceBadge = getMemberInstanceBadge(m, rawMembers);

    if (m.role === "mr_review" && m.engine === "mr_gateway" && m.mr) {
      const mr = m.mr;
      const cp = mr.checkpointsSummary;
      const cpBadge = cp
        ? cp.allPass
          ? `<span class="tag tag-green">卡点全过${cp.approvedUsers?.length ? ` (${esc(cp.approvedUsers.join(","))})` : ""}</span>`
          : `<span class="tag tag-amber">待通过卡点</span>`
        : `<span class="tag">卡点待查</span>`;
      const pairedDev = members.find((x) => x.id === m.pairedDevMemberId) || devMembers[0];

      return `
      <div class="gc-drawer-card" data-member-card="${esc(m.id)}">
        <div class="gc-drawer-card-head">
          <div class="gc-drawer-card-who">
            ${renderRoleAvatar("mr_review", { size: "sm", label: m.label, status: m.status, instanceBadge })}
            <div style="min-width:0;">
              <div style="display:flex;align-items:center;gap:5px;">
                <strong class="truncate">${esc(m.label)}</strong>
                ${mrStatusTag(m.status)}
              </div>
              <a class="mono" style="font-size:11px;color:var(--accent,#51a2ff);" href="${esc(mr.mrUrl)}" target="_blank" rel="noopener">${esc(mr.repoName)} !${esc(mr.mrId)}</a>
            </div>
          </div>
        </div>
        <div class="gc-drawer-card-meta">
          <div class="truncate" title="${esc(mr.title || "")}">${esc(mr.title || "")}</div>
          <div class="mono">分支: ${esc(mr.sourceBranch || "?")} → ${esc(mr.targetBranch || "master")} · R${mr.round || 0}</div>
          <div>评审人: <strong>${esc(mr.currentReviewer?.name || "等待项目管理分配")}</strong></div>
          <div>对应研发: <strong>${esc(pairedDev?.label || "未绑定")}</strong></div>
          <div class="gc-mr-badge-row">${cpBadge}<span class="tag">${mr.autoMerge ? "自动合并: 开" : "自动合并: 关"}</span></div>
          ${mr.lastError ? `<div style="color:var(--red-fg)">${esc(mr.lastError)}</div>` : ""}
        </div>
        ${renderMemberDrawerProgressHtml(chat, m)}
        <div class="gc-drawer-card-actions">
          <button type="button" class="gc-drawer-mini-btn primary" data-mention-id="${esc(m.id)}" data-mention-label="${esc(m.label)}">@发评审群</button>
          ${mr.mrUrl ? `<button type="button" class="gc-drawer-mini-btn" data-open-mr-browser="${esc(mr.mrUrl)}">打开 MR 页面</button>` : ""}
          <button type="button" class="gc-drawer-mini-btn" data-mr-act="nudge" data-mr-mid="${esc(m.id)}">复查卡点</button>
          <button type="button" class="gc-drawer-mini-btn" data-mr-act="reassign" data-mr-mid="${esc(m.id)}">换评审人</button>
          <button type="button" class="gc-drawer-mini-btn" data-mr-act="toggle_auto_merge" data-mr-mid="${esc(m.id)}">${mr.autoMerge ? "关自动合" : "开自动合"}</button>
          <button type="button" class="gc-drawer-mini-btn" data-mr-act="${m.status === "paused" ? "resume" : "pause"}" data-mr-mid="${esc(m.id)}">${m.status === "paused" ? "恢复" : "暂停"}</button>
          ${!["merged", "closed"].includes(m.status) ? `<button type="button" class="gc-drawer-mini-btn primary" data-mr-act="merge" data-mr-mid="${esc(m.id)}">一键合并</button>` : ""}
          <button type="button" class="gc-drawer-mini-btn" data-view-role-messages="${esc(m.id)}">看消息</button>
          <button type="button" class="gc-drawer-mini-btn danger" data-remove-member="${esc(m.id)}">移出</button>
        </div>
      </div>`;
    }

    const memberProvider = normalizeCliProviderId(m.provider || "agy");
    const memberModelDisplay = formatProviderModelDisplay(memberProvider, m.effectiveModel || m.model || "", m.effort || "");
    const memberEditProviders = getSortedProvidersList().filter(
      (p) => p.available !== false || p.id === memberProvider || p.id === "agy",
    );
    const memberEffortVal = String(m.effort || "").trim().toLowerCase();
    const memberEditEfforts = sortEffortLevels([
      ...EFFORT_ORDER,
      ...(memberEffortVal ? [memberEffortVal] : []),
    ]);

    const memberEditCatalog = getModelCatalogForProvider(memberProvider);
    const memberEditDatalistId = `memberEditModels_${String(m.id || "").replace(/[^a-zA-Z0-9_-]/g, "_")}`;
    const memberEditDatalistOptions = (() => {
      const seenIds = new Set();
      const opts = [];
      for (const item of memberEditCatalog) {
        if (!item?.id || seenIds.has(item.id)) continue;
        seenIds.add(item.id);
        const lbl = [item.label && item.label !== item.id ? item.label : "", item.isDefault ? "默认" : ""].filter(Boolean).join(" · ");
        opts.push(`<option value="${esc(item.id)}"${lbl ? ` label="${esc(lbl)}"` : ""}></option>`);
      }
      return opts.join("");
    })();

    const editFormHtml = isEditing
      ? `<form class="gc-drawer-inline-form" data-member-edit-form="${esc(m.id)}">
           ${
             ["dev", "qa", "custom"].includes(m.role)
               ? `<label>分工方向 / 专长
                    <input type="text" name="specialty" class="input" value="${esc(m.specialty || "")}" placeholder="例如：前端 UI / 后端 API / 回归测试" />
                  </label>
                  <label>负责路径 / 模块（逗号分隔）
                    <input type="text" name="ownedPaths" class="input mono" value="${esc((m.ownedPaths || []).join(", "))}" placeholder="例如：src/ui/, src/styles.css" />
                  </label>
                  <label>当前任务说明
                    <input type="text" name="currentTask" class="input" value="${esc(m.currentTask || "")}" placeholder="简述该角色当前负责的任务范围" />
                  </label>`
               : ""
           }
           <div class="form-row-2">
             <label>CLI 引擎
               <select name="provider" class="input" data-prev-provider="${esc(memberProvider)}">
                 ${memberEditProviders
                   .map((p) => {
                     const avail = p.available !== false;
                     const label = `${getCliProviderDisplayName(p.id)}${!avail ? "（不可用）" : ""}`;
                     return `<option value="${esc(p.id)}" ${p.id === memberProvider ? "selected" : ""}${!avail && p.id !== memberProvider ? " disabled" : ""}>${esc(label)}</option>`;
                   })
                   .join("")}
               </select>
             </label>
             <label>模型（留空沿用默认）
               <input type="text" name="model" class="input mono" list="${esc(memberEditDatalistId)}" value="${esc(m.model || "")}" placeholder="${esc(m.effectiveModel || getProviderDefaultModel(memberProvider) || "")}" />
               <datalist id="${esc(memberEditDatalistId)}" data-member-edit-datalist>${memberEditDatalistOptions}</datalist>
             </label>
           </div>
           <div class="member-edit-model-hint hidden" data-member-edit-model-hint></div>
           <div class="form-row-2">
             <label>思考强度
               <select name="effort" class="input">
                 <option value="" ${!memberEffortVal ? "selected" : ""}>默认</option>
                 ${memberEditEfforts
                   .map(
                     (lv) =>
                       `<option value="${esc(lv)}" ${memberEffortVal === lv ? "selected" : ""}>${esc(EFFORT_LABELS[lv] || lv)}</option>`,
                   )
                   .join("")}
               </select>
             </label>
             <label>执行模式
               <select name="mode" class="input">
                 <option value="auto" ${(m.mode || "auto") === "auto" ? "selected" : ""}>Auto</option>
                 <option value="plan" ${m.mode === "plan" ? "selected" : ""}>Plan</option>
                 <option value="accept-edits" ${m.mode === "accept-edits" ? "selected" : ""}>Accept Edits</option>
               </select>
             </label>
           </div>
           <label>工作目录覆盖（留空共享群目录）
             <input type="text" name="cwd" class="input mono" value="${esc(m.cwd || "")}" placeholder="${esc(m.effectiveCwd || "")}" />
           </label>
           ${
             m.role === "custom"
               ? `<label>角色提示词
                    <textarea name="systemPrompt" class="textarea" rows="2">${esc(m.systemPrompt || "")}</textarea>
                  </label>`
               : ""
           }
           <div style="display:flex;gap:6px;justify-content:flex-end;">
             <button type="button" class="btn btn-ghost btn-xs" data-cancel-member-edit>取消</button>
             <button type="submit" class="btn btn-primary btn-xs">保存</button>
           </div>
         </form>`
      : "";

    const ownedPathsHtml = Array.isArray(m.ownedPaths) && m.ownedPaths.length
      ? `<div class="gc-drawer-paths-row"><span>负责:</span>${renderOwnedPathsHtml(m.ownedPaths, { max: 4 })}</div>`
      : "";

    const isInterrupted = !busy && m.status === "interrupted";
    const isError = !busy && (m.status === "error" || m.status === "failed");
    const rec = normalizeChatRecovery(chat);
    const recMember = rec?.members?.find((rm) => rm.memberId === m.id) || null;
    const stateDotCls = busy
      ? "busy"
      : isInterrupted
        ? "interrupted"
        : (rt.pendingCount || 0) > 0
          ? "paused"
          : isError
            ? "error"
            : "online";
    const stateDotTitle = busy
      ? "执行中"
      : isInterrupted
        ? "断点中断（待恢复）"
        : (rt.pendingCount || 0) > 0
          ? `排队 ${rt.pendingCount}`
          : isError
            ? "执行失败"
            : "待命";
    const subText = busy
      ? rt.lastActivity || "处理中..."
      : isInterrupted
        ? recMember?.lastActivity || "断点中断 · 等待恢复"
        : memberModelDisplay;

    return `
    <div class="gc-drawer-card${m.dynamic ? " is-dynamic" : ""}${busy ? " is-busy" : ""}${isInterrupted ? " is-interrupted" : ""}${isError ? " is-error" : ""}" data-member-card="${esc(m.id)}">
      <div class="gc-drawer-card-head">
        <div class="gc-drawer-card-who">
          ${renderRoleAvatar(m.role, { size: "sm", label: m.label, busy, status: m.status, instanceBadge, title: getMemberTooltip(m) })}
          <div style="min-width:0;">
            <div class="gc-drawer-card-title-row">
              <strong class="truncate">${esc(m.label)}</strong>
              <span class="gc-role-badge gc-role-${esc(m.role)}">${esc(m.roleTag || m.role)}</span>
              ${isInterrupted ? '<span class="gc-member-status-badge is-interrupted" title="因应用关闭或重启中断，等待恢复">断点中断</span>' : ""}
              ${isError ? '<span class="gc-member-status-badge is-error" title="最近一次执行失败">执行失败</span>' : ""}
              ${renderSpecialtyPillHtml(m.specialty, { compact: true })}
              ${m.dynamic ? `<span class="gc-dynamic-badge" title="${esc(m.allocationReason || "主管理按工作量动态分配")}">主管分配</span>` : ""}
            </div>
            <div class="${isInterrupted ? "gc-drawer-sub-interrupted" : "muted"} truncate" style="font-size:11px;" title="${esc(subText)}">${esc(subText)}</div>
          </div>
        </div>
        <span class="gc-member-state-dot ${stateDotCls}" title="${esc(stateDotTitle)}"></span>
      </div>
      ${renderMemberDrawerProgressHtml(chat, m)}
      <div class="gc-drawer-card-meta">
        ${memberProvider !== "agy" ? `<div class="gc-drawer-model-meta mono truncate" title="${esc(getCliProviderDisplayName(memberProvider))} · ${esc(m.effectiveModel || m.model || "默认模型")}">模型: ${esc(memberModelDisplay)}</div>` : ""}
        ${m.currentTask ? `<div class="gc-drawer-task" title="${esc(m.currentTask)}">任务: ${esc(m.currentTask)}</div>` : ""}
        ${ownedPathsHtml}
        ${m.allocationReason ? `<div class="truncate" title="${esc(m.allocationReason)}">分配原因: ${esc(m.allocationReason)}</div>` : ""}
        ${
          m.role === "mr_review" && m.peerMr
            ? `<div class="mono truncate">${
                m.peerMr.mrUrl
                  ? `<a style="color:var(--accent,#51a2ff);" href="${esc(m.peerMr.mrUrl)}" target="_blank" rel="noopener">${esc(m.peerMr.repoName || "MR")}${m.peerMr.mrId ? ` !${esc(m.peerMr.mrId)}` : ""}</a>`
                  : `${esc(m.peerMr.repoName || "MR")}${m.peerMr.mrId ? ` !${esc(m.peerMr.mrId)}` : ""}`
              }${m.peerMr.author ? ` · 作者: ${esc(m.peerMr.author)}` : ""}</div>`
            : ""
        }
        ${m.role === "mr_review" && m.peerMr?.sourceBranch ? `<div class="mono truncate">分支: ${esc(m.peerMr.sourceBranch)}${m.peerMr.headSha ? ` @ ${esc(m.peerMr.headSha)}` : ""}</div>` : ""}
        ${m.role === "mr_review" && m.peerMr?.requesterName ? `<div>请求方: <strong>${esc(m.peerMr.requesterName)}</strong></div>` : ""}
        <div class="mono truncate" title="${esc(m.effectiveCwd || "")}">目录: ${esc(shortDirLabel(m.effectiveCwd || "") || "默认")}</div>
        ${m.worktreePath ? `<div class="mono truncate" title="${esc(m.worktreePath)}">Worktree: ${esc(shortDirLabel(m.worktreePath))}${m.isolateWorktree ? " (独立隔离)" : m.ownedWorktree ? " (托管)" : ""}</div>` : ""}
        ${m.conversationId ? `<div class="mono muted">Conv: ${esc(m.conversationId.slice(0, 8))}</div>` : ""}
      </div>
      <div class="gc-drawer-card-actions">
        <button type="button" class="gc-drawer-mini-btn primary" data-mention-id="${esc(m.id)}" data-mention-label="${esc(m.label)}">@他</button>
        ${m.role === "mr_review" && m.peerMr?.mrUrl ? `<button type="button" class="gc-drawer-mini-btn primary" data-open-mr-browser="${esc(m.peerMr.mrUrl)}">打开 MR 页面</button>` : ""}
        ${m.role === "mr_review" && (m.peerMr?.sourceBranch || m.peerMr?.mrId) ? `<button type="button" class="gc-drawer-mini-btn" data-prepare-peer-wt="${esc(m.id)}">${m.worktreePath ? "刷新分支 Worktree" : "准备分支 Worktree"}</button>` : ""}
        ${isSubRole ? `<button type="button" class="gc-drawer-mini-btn" data-view-role-messages="${esc(m.id)}">看消息</button>` : ""}
        <button type="button" class="gc-drawer-mini-btn ${isEditing ? "primary" : ""}" data-edit-member="${esc(m.id)}">设置</button>
        ${busy ? `<button type="button" class="gc-drawer-mini-btn danger" data-abort-member="${esc(m.id)}" data-clear-queue="1">人工打断</button>` : ""}
        ${busy && (rt.pendingCount || 0) > 0 ? `<button type="button" class="gc-drawer-mini-btn primary" data-interrupt-next-member="${esc(m.id)}">切入排队 (${rt.pendingCount})</button>` : ""}
        ${(rt.pendingCount || 0) > 0 ? `<button type="button" class="gc-drawer-mini-btn" data-clear-queue-member="${esc(m.id)}">清空排队</button>` : ""}
        <button type="button" class="gc-drawer-mini-btn" data-reset-member="${esc(m.id)}">重置上下文</button>
        ${!m.builtin ? `<button type="button" class="gc-drawer-mini-btn danger" data-remove-member="${esc(m.id)}">移出</button>` : ""}
      </div>
      ${editFormHtml}
    </div>`;
  };

  if (embedded) {
    return `
      <div class="gc-drawer-scroll wb-members-manage-scroll" style="display:flex;flex-direction:column;gap:8px;padding:10px;">
        ${teamSummaryHtml}
        ${members.map(renderCard).join("")}
      </div>`;
  }

  return `
    <div class="gc-drawer-head">
      <div class="gc-drawer-title">
        <span>群成员</span>
        <span class="count-pill">${members.length}</span>
      </div>
      <div style="display:flex;align-items:center;gap:4px;">
        <button type="button" class="btn btn-primary btn-xs" data-open-invite-role>${SVG.plus}<span>拉人</span></button>
        <button type="button" class="icon-btn" data-close-members title="收起群成员" aria-label="收起群成员">${SVG.close}</button>
      </div>
    </div>
    <div class="gc-drawer-scroll" style="display:flex;flex-direction:column;gap:8px;padding:10px;">
      ${teamSummaryHtml}
      ${members.map(renderCard).join("")}
    </div>`;
}

// ==================== T3 Code Unified Composer Engine ====================

function normalizeCliProviderId(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s === "antigravity" || s === "agy") return "agy";
  if (s === "codex" || s === "codex-cli") return "codex";
  if (s === "claude" || s === "claude-code") return "claude";
  return s;
}

function getProviderInfo(providerId) {
  const id = normalizeCliProviderId(providerId);
  return (Array.isArray(state.providers) ? state.providers : []).find(
    (p) => normalizeCliProviderId(p?.id) === id,
  ) || null;
}

function getCliProviderShortName(providerId) {
  const id = normalizeCliProviderId(providerId);
  if (CLI_PROVIDER_META[id]?.shortLabel) return CLI_PROVIDER_META[id].shortLabel;
  const info = getProviderInfo(id);
  if (info?.name) return String(info.name).trim();
  return id ? id.charAt(0).toUpperCase() + id.slice(1) : "Antigravity";
}

function getCliProviderDisplayName(providerId) {
  const id = normalizeCliProviderId(providerId);
  if (CLI_PROVIDER_META[id]?.name) return CLI_PROVIDER_META[id].name;
  const info = getProviderInfo(id);
  if (info?.name) return String(info.name).trim();
  return getCliProviderShortName(id);
}

function getDefaultCliProviderId() {
  if (state.defaultProvider) return normalizeCliProviderId(state.defaultProvider);
  const def = (Array.isArray(state.providers) ? state.providers : []).find((p) => p?.isDefault);
  if (def?.id) return normalizeCliProviderId(def.id);
  const cfgDef = state.config?.providers?.defaultProvider;
  if (cfgDef) return normalizeCliProviderId(cfgDef);
  return "agy";
}

function isProviderConnected(p) {
  if (!p || typeof p !== "object") return false;
  if (typeof p.connected === "boolean") return p.connected;
  if (typeof p.enabled === "boolean") return p.enabled && p.available !== false;
  return p.available !== false;
}

function isProviderDefault(p) {
  if (!p || typeof p !== "object") return false;
  if (typeof p.isDefault === "boolean") return p.isDefault;
  return normalizeCliProviderId(p.id) === getDefaultCliProviderId();
}

function formatCliVersionShort(version) {
  const raw = String(version || "").trim();
  if (!raw) return "";
  const m = raw.match(/\bv?(\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?)/);
  if (m) return `v${m[1]}`;
  return raw.split(/\s+/)[0];
}

function getSortedProvidersList() {
  const raw = Array.isArray(state.providers) && state.providers.length > 0
    ? state.providers
    : [
        { id: "agy", name: "Antigravity", available: true, enabled: true, connected: true, isDefault: true, version: "", defaultModel: "", defaultEffort: "", models: [] },
      ];
  const defId = getDefaultCliProviderId();
  const byId = new Map();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const id = normalizeCliProviderId(item.id);
    if (!byId.has(id)) {
      const avail = item.available !== false;
      const connected =
        typeof item.connected === "boolean"
          ? item.connected
          : typeof item.enabled === "boolean"
            ? item.enabled && avail
            : avail;
      byId.set(id, {
        ...item,
        id,
        name: String(item.name || getCliProviderDisplayName(id)).trim(),
        available: avail,
        enabled: typeof item.enabled === "boolean" ? item.enabled : connected,
        connected,
        isDefault: typeof item.isDefault === "boolean" ? item.isDefault : id === defId,
      });
    }
  }
  if (!byId.has("agy")) {
    byId.set("agy", {
      id: "agy",
      name: "Antigravity",
      available: true,
      enabled: true,
      connected: true,
      isDefault: defId === "agy",
      version: "",
      defaultModel: "",
      defaultEffort: "",
      models: [],
    });
  }
  return [...byId.values()].sort((a, b) => {
    const ia = CLI_PROVIDER_ORDER.indexOf(a.id);
    const ib = CLI_PROVIDER_ORDER.indexOf(b.id);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return a.id.localeCompare(b.id);
  });
}

function normalizeModelEntry(raw, fallbackCliProvider = "agy") {
  if (!raw) return null;
  if (typeof raw === "string") {
    const id = raw.trim();
    if (!id) return null;
    const cli = normalizeCliProviderId(fallbackCliProvider);
    return {
      id,
      label: id,
      baseId: id,
      baseLabel: id,
      effort: "",
      defaultEffort: "",
      effortMode: cli === "agy" ? "suffix" : "flag",
      provider: getCliProviderDisplayName(cli),
      cliProvider: cli,
      contextWindowMax: 0,
      isDefault: false,
      description: "",
    };
  }
  if (typeof raw !== "object") return null;
  const id = String(raw.id || "").trim();
  if (!id) return null;
  const cli = normalizeCliProviderId(raw.cliProvider || fallbackCliProvider);
  const effortMode =
    raw.effortMode === "flag" || raw.effortMode === "suffix"
      ? raw.effortMode
      : cli === "agy"
        ? "suffix"
        : "flag";
  const supportedEfforts = Array.isArray(raw.supportedEfforts)
    ? [...new Set(raw.supportedEfforts.map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))]
    : undefined;
  const baseId = String(raw.baseId || id).trim() || id;
  const label = String(raw.label || id).trim() || id;
  const baseLabel = String(raw.baseLabel || label || baseId).trim() || baseId;
  return {
    id,
    label,
    baseId,
    baseLabel,
    effort: String(raw.effort || "").trim().toLowerCase(),
    defaultEffort: String(raw.defaultEffort || "").trim().toLowerCase(),
    ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
    effortMode,
    provider: String(raw.provider || (cli === "agy" ? "Other" : getCliProviderDisplayName(cli))).trim(),
    cliProvider: cli,
    contextWindowMax: Number(raw.contextWindowMax || 0) || 0,
    isDefault: Boolean(raw.isDefault),
    description: String(raw.description || "").trim(),
  };
}

function mergeNormalizedModelEntry(prev, next) {
  if (!prev) return next;
  if (!next) return prev;
  const supportedEfforts =
    Array.isArray(next.supportedEfforts) && next.supportedEfforts.length > 0
      ? next.supportedEfforts
      : Array.isArray(prev.supportedEfforts)
        ? prev.supportedEfforts
        : next.supportedEfforts;
  return {
    ...prev,
    ...next,
    label: next.label && next.label !== next.id ? next.label : prev.label || next.label,
    baseLabel: next.baseLabel && next.baseLabel !== next.baseId ? next.baseLabel : prev.baseLabel || next.baseLabel,
    effort: next.effort || prev.effort || "",
    defaultEffort: next.defaultEffort || prev.defaultEffort || "",
    ...(supportedEfforts !== undefined ? { supportedEfforts } : {}),
    effortMode: next.effortMode || prev.effortMode || (next.cliProvider === "agy" ? "suffix" : "flag"),
    provider: next.provider && next.provider !== "Other" ? next.provider : prev.provider || next.provider,
    contextWindowMax: next.contextWindowMax || prev.contextWindowMax || 0,
    isDefault: Boolean(prev.isDefault || next.isDefault),
    description: next.description || prev.description || "",
  };
}

function getUnifiedModelCatalog() {
  const byKey = new Map();
  const pushEntry = (raw, fallbackCli = "agy") => {
    const norm = normalizeModelEntry(raw, fallbackCli);
    if (!norm) return;
    const key = `${norm.cliProvider}::${norm.id}`;
    byKey.set(key, mergeNormalizedModelEntry(byKey.get(key), norm));
  };

  let hasAgyFromModels = false;
  if (Array.isArray(state.models)) {
    for (const m of state.models) {
      const norm = normalizeModelEntry(m, "agy");
      if (!norm) continue;
      if (norm.cliProvider === "agy") hasAgyFromModels = true;
      pushEntry(norm, norm.cliProvider);
    }
  }
  if (Array.isArray(state.providers)) {
    for (const p of state.providers) {
      const cli = normalizeCliProviderId(p?.id);
      if (cli === "agy" && hasAgyFromModels) continue;
      if (Array.isArray(p?.models)) {
        for (const m of p.models) pushEntry(m, cli);
      }
    }
  }

  let hasAgy = false;
  for (const m of byKey.values()) {
    if (m.cliProvider === "agy") {
      hasAgy = true;
      break;
    }
  }
  if (!hasAgy) {
    for (const m of DEFAULT_MODELS_UI) pushEntry(m, "agy");
  }

  // Enrich default model / default effort hints from /api/providers metadata
  const list = [...byKey.values()];
  if (Array.isArray(state.providers)) {
    for (const p of state.providers) {
      const cli = normalizeCliProviderId(p?.id);
      const provDefaultModel = String(p?.defaultModel || "").trim();
      const provDefaultEffort = String(p?.defaultEffort || "").trim().toLowerCase();
      const cliModels = list.filter((m) => m.cliProvider === cli);
      const hasMarkedDefault = cliModels.some((m) => m.isDefault);
      for (const m of cliModels) {
        if (!hasMarkedDefault && provDefaultModel && (m.id === provDefaultModel || m.baseId === provDefaultModel)) {
          m.isDefault = true;
        }
        if (m.effortMode === "flag" && !m.defaultEffort && provDefaultEffort) {
          m.defaultEffort = provDefaultEffort;
        }
      }
    }
  }
  return list;
}

function getModelCatalogForProvider(cliProvider = "agy") {
  const target = normalizeCliProviderId(cliProvider);
  const all = getUnifiedModelCatalog();
  return all.filter((m) => m.cliProvider === target);
}

function getModelCatalog(cliProvider = "") {
  const raw = String(cliProvider || "").trim().toLowerCase();
  if (raw && raw !== "all") return getModelCatalogForProvider(raw);
  return getUnifiedModelCatalog();
}

function getProviderDefaultModel(cliProvider = "agy") {
  const cli = normalizeCliProviderId(cliProvider);
  const pInfo = getProviderInfo(cli);
  const catalog = getModelCatalogForProvider(cli);
  if (pInfo?.defaultModel) return String(pInfo.defaultModel).trim();
  const marked = catalog.find((m) => m.isDefault);
  if (marked?.id) return marked.id;
  if (catalog[0]?.id) return catalog[0].id;
  return cli === "agy" ? "gemini-2.5-pro" : "";
}

function getProviderDefaultEffort(cliProvider = "agy", modelId = "") {
  const cli = normalizeCliProviderId(cliProvider);
  const cleanId = String(modelId || "").trim();
  const catalog = getModelCatalogForProvider(cli);
  if (cleanId) {
    const exact = catalog.find((m) => m.id === cleanId || m.baseId === cleanId);
    if (exact?.defaultEffort) return exact.defaultEffort;
    if (exact?.effort) return exact.effort;
  }
  const pInfo = getProviderInfo(cli);
  return String(pInfo?.defaultEffort || "").trim().toLowerCase();
}

function getModelFamilies(cliProvider = "agy") {
  const raw = String(cliProvider || "").trim().toLowerCase();
  const isAll = raw === "all";
  const target = isAll ? "" : normalizeCliProviderId(raw || "agy");
  const catalog = isAll ? getUnifiedModelCatalog() : getModelCatalogForProvider(target);
  const byKey = new Map();
  for (const m of catalog) {
    const baseId = m.baseId || m.id;
    const key = isAll ? `${m.cliProvider}::${baseId}` : baseId;
    if (!byKey.has(key)) {
      byKey.set(key, {
        baseId,
        baseLabel: m.baseLabel || m.label || m.id,
        provider: m.provider || (m.cliProvider === "agy" ? "Other" : getCliProviderDisplayName(m.cliProvider)),
        cliProvider: m.cliProvider,
        effortMode: m.effortMode || (m.cliProvider === "agy" ? "suffix" : "flag"),
        defaultEffort: m.defaultEffort || "",
        supportedEfforts: Array.isArray(m.supportedEfforts) ? [...m.supportedEfforts] : undefined,
        isDefault: Boolean(m.isDefault),
        description: m.description || "",
        contextWindowMax: m.contextWindowMax || 0,
        variants: [],
      });
    }
    const fam = byKey.get(key);
    fam.variants.push(m);
    if (m.isDefault) fam.isDefault = true;
    if (!fam.description && m.description) fam.description = m.description;
    if (!fam.defaultEffort && m.defaultEffort) fam.defaultEffort = m.defaultEffort;
    if (!fam.contextWindowMax && m.contextWindowMax) fam.contextWindowMax = m.contextWindowMax;
    if (Array.isArray(m.supportedEfforts)) {
      if (!Array.isArray(fam.supportedEfforts)) {
        fam.supportedEfforts = [...m.supportedEfforts];
      } else {
        for (const e of m.supportedEfforts) {
          if (!fam.supportedEfforts.includes(e)) fam.supportedEfforts.push(e);
        }
      }
    }
  }
  return [...byKey.values()];
}

function sortEffortLevels(levels = []) {
  return [...new Set((levels || []).map((e) => String(e || "").trim().toLowerCase()).filter(Boolean))].sort((a, b) => {
    const ia = EFFORT_ORDER.indexOf(a);
    const ib = EFFORT_ORDER.indexOf(b);
    return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
  });
}

function describeActiveModel(modelId, explicitEffort = "", cliProvider = "") {
  const cleanExplicitProv = String(cliProvider || "").trim();
  const cleanExplicitEffort = String(explicitEffort || "").trim().toLowerCase();
  const rawInputId = String(modelId || "").trim();

  let resolvedCli = cleanExplicitProv ? normalizeCliProviderId(cleanExplicitProv) : "";
  if (!resolvedCli && rawInputId) {
    const all = getUnifiedModelCatalog();
    const agyHit = all.find((m) => m.cliProvider === "agy" && m.id === rawInputId);
    const anyHit = agyHit || all.find((m) => m.id === rawInputId || m.baseId === rawInputId);
    resolvedCli = anyHit ? anyHit.cliProvider : "agy";
  }
  if (!resolvedCli) resolvedCli = "agy";

  const pInfo = getProviderInfo(resolvedCli);
  const rawId = rawInputId || getProviderDefaultModel(resolvedCli);
  const catalog = getModelCatalogForProvider(resolvedCli);
  const exact = rawId
    ? catalog.find((m) => m.id === rawId) || catalog.find((m) => m.effortMode === "flag" && m.baseId === rawId)
    : null;

  if (exact) {
    const effMode = exact.effortMode || (resolvedCli === "agy" ? "suffix" : "flag");
    const fam = getModelFamilies(resolvedCli).find((f) => f.baseId === (exact.baseId || exact.id));
    if (effMode === "flag") {
      const explicitSupported = Array.isArray(exact.supportedEfforts)
        ? exact.supportedEfforts
        : Array.isArray(fam?.supportedEfforts)
          ? fam.supportedEfforts
          : undefined;
      const resolvedEffort =
        cleanExplicitEffort ||
        exact.defaultEffort ||
        exact.effort ||
        String(pInfo?.defaultEffort || "").trim().toLowerCase() ||
        "";
      let availableEfforts = [];
      if (explicitSupported !== undefined) {
        availableEfforts = sortEffortLevels(
          resolvedEffort && explicitSupported.length > 0 && !explicitSupported.includes(resolvedEffort)
            ? [...explicitSupported, resolvedEffort]
            : explicitSupported,
        );
      } else if (resolvedEffort) {
        availableEfforts = sortEffortLevels(["low", "medium", "high", resolvedEffort]);
      }
      return {
        id: exact.id,
        baseId: exact.baseId || exact.id,
        baseLabel: exact.baseLabel || exact.label || exact.id,
        label: exact.label || exact.id,
        effort: availableEfforts.length > 0 || explicitSupported === undefined ? resolvedEffort : "",
        defaultEffort: exact.defaultEffort || "",
        effortMode: "flag",
        provider: exact.provider || getCliProviderDisplayName(resolvedCli),
        cliProvider: resolvedCli,
        availableEfforts,
        isDefault: Boolean(exact.isDefault),
        description: exact.description || "",
        contextWindowMax: exact.contextWindowMax || 0,
      };
    }

    const availableEfforts = sortEffortLevels((fam?.variants || []).map((v) => v.effort).filter(Boolean));
    return {
      id: exact.id,
      baseId: exact.baseId || exact.id,
      baseLabel: exact.baseLabel || exact.label || exact.id,
      label: exact.label || exact.id,
      effort: cleanExplicitEffort || exact.effort || "",
      defaultEffort: exact.defaultEffort || "",
      effortMode: "suffix",
      provider: exact.provider || "Other",
      cliProvider: resolvedCli,
      availableEfforts,
      isDefault: Boolean(exact.isDefault),
      description: exact.description || "",
      contextWindowMax: exact.contextWindowMax || 0,
    };
  }

  // Fallback when active model ID is custom / not yet in catalog
  if (resolvedCli !== "agy") {
    const fallbackEffort =
      cleanExplicitEffort || String(pInfo?.defaultEffort || "").trim().toLowerCase() || "";
    const fallbackEfforts = fallbackEffort
      ? sortEffortLevels(["low", "medium", "high", "xhigh", fallbackEffort])
      : [];
    return {
      id: rawId,
      baseId: rawId,
      baseLabel: rawId || "默认模型",
      label: rawId || "默认模型",
      effort: fallbackEffort,
      defaultEffort: String(pInfo?.defaultEffort || "").trim().toLowerCase(),
      effortMode: "flag",
      provider: getCliProviderDisplayName(resolvedCli),
      cliProvider: resolvedCli,
      availableEfforts: fallbackEfforts,
      isDefault: false,
      description: "",
      contextWindowMax: 0,
    };
  }

  const fallbackAgyId = rawId || "gemini-2.5-pro";
  const effMatch = fallbackAgyId.match(EFFORT_SUFFIX_RE);
  const effort = cleanExplicitEffort || (effMatch ? effMatch[2].toLowerCase() : "");
  const baseId = effMatch ? effMatch[1] : fallbackAgyId;
  return {
    id: fallbackAgyId,
    baseId,
    baseLabel: baseId,
    label: fallbackAgyId,
    effort,
    defaultEffort: "",
    effortMode: "suffix",
    provider: "Other",
    cliProvider: "agy",
    availableEfforts: effort ? sortEffortLevels(["low", "medium", "high", "xhigh", effort]) : [],
    isDefault: false,
    description: "",
    contextWindowMax: 0,
  };
}

function resolveModelForFamilyAndEffort(baseId, desiredEffort = "", cliProvider = "agy") {
  const targetCli = normalizeCliProviderId(cliProvider);
  const cleanDesired = String(desiredEffort || "").trim().toLowerCase();
  const fam = getModelFamilies(targetCli).find((f) => f.baseId === baseId);
  const exactInCatalog = fam?.variants?.[0] || getModelCatalogForProvider(targetCli).find((m) => m.id === baseId || m.baseId === baseId) || null;
  const effMode =
    fam?.effortMode ||
    exactInCatalog?.effortMode ||
    (targetCli === "agy" ? "suffix" : "flag");

  if (effMode === "flag") {
    const modelId = exactInCatalog?.id || baseId;
    const supported = Array.isArray(exactInCatalog?.supportedEfforts)
      ? exactInCatalog.supportedEfforts
      : Array.isArray(fam?.supportedEfforts)
        ? fam.supportedEfforts
        : undefined;
    const provDefEff = getProviderDefaultEffort(targetCli, modelId);
    const modelDefEff = exactInCatalog?.defaultEffort || fam?.defaultEffort || provDefEff;
    let resolvedEffort = "";
    if (supported !== undefined) {
      if (supported.length === 0) {
        resolvedEffort = "";
      } else if (cleanDesired && supported.includes(cleanDesired)) {
        resolvedEffort = cleanDesired;
      } else if (modelDefEff && supported.includes(modelDefEff)) {
        resolvedEffort = modelDefEff;
      } else {
        const pref = ["medium", "high", "low", "xhigh", "minimal", "none"];
        resolvedEffort = pref.find((e) => supported.includes(e)) || supported[0];
      }
    } else {
      resolvedEffort = cleanDesired || modelDefEff || "";
    }
    return { provider: targetCli, model: modelId, effort: resolvedEffort };
  }

  // effortMode === "suffix" (agy)
  if (!fam || !fam.variants.length) {
    return {
      provider: targetCli,
      model: cleanDesired ? `${baseId}-${cleanDesired}` : baseId,
      effort: cleanDesired,
    };
  }
  if (cleanDesired) {
    const exact = fam.variants.find((v) => v.effort === cleanDesired);
    if (exact) return { provider: targetCli, model: exact.id, effort: exact.effort };
  }
  const prefOrder = ["high", "medium", "xhigh", "low", ""];
  for (const e of prefOrder) {
    const hit = fam.variants.find((v) => v.effort === e);
    if (hit) return { provider: targetCli, model: hit.id, effort: hit.effort };
  }
  return {
    provider: targetCli,
    model: fam.variants[0].id,
    effort: fam.variants[0].effort || "",
  };
}

function formatProviderModelDisplay(cliProvider, modelId = "", effort = "") {
  const cli = normalizeCliProviderId(cliProvider);
  const rawModel = String(modelId || "").trim();
  const baseText = rawModel || "默认模型";
  const effShort = effort ? SHORT_EFFORT_LABELS[String(effort).trim().toLowerCase()] || effort : "";
  const withEff = effShort && rawModel && !rawModel.toLowerCase().endsWith(`-${String(effort).trim().toLowerCase()}`)
    ? `${baseText} · ${effShort}`
    : baseText;
  if (cli !== "agy") {
    return `${getCliProviderShortName(cli)} · ${withEff}`;
  }
  return withEff;
}

function getModelsCatalogRenderSig() {
  const pSig = (Array.isArray(state.providers) ? state.providers : [])
    .map(
      (p) =>
        `${p?.id || ""}:${p?.available === false ? 0 : 1}:${isProviderConnected(p) ? 1 : 0}:${isProviderDefault(p) ? 1 : 0}:${p?.defaultModel || ""}:${p?.defaultEffort || ""}:${p?.modelCount ?? (Array.isArray(p?.models) ? p.models.length : 0)}`,
    )
    .join(",");
  return `${state.defaultProvider || ""}|${state.models.length}|${pSig}`;
}

function syncSettingsModelSuggestions() {
  const datalist = document.getElementById("modelSuggestions");
  if (!datalist) return;
  const unified = getUnifiedModelCatalog();
  const seen = new Set();
  const entries = [];
  const push = (m) => {
    const id = String(m?.id || "").trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const cli = normalizeCliProviderId(m.cliProvider || "agy");
    const prefix = cli !== "agy" ? `${getCliProviderShortName(cli)} · ` : "";
    const baseName = m.label && m.label !== id ? m.label : "";
    const suffix = m.isDefault ? " (默认)" : "";
    const hintLabel = prefix || baseName || suffix ? `${prefix}${baseName || id}${suffix}` : "";
    entries.push({ id, hintLabel });
  };
  // Prefer models from connected providers first, then available providers, then remaining & baseline models
  const sortedProvs = getSortedProvidersList();
  const connectedSet = new Set(sortedProvs.filter((p) => isProviderConnected(p)).map((p) => p.id));
  const availSet = new Set(sortedProvs.filter((p) => p.available !== false).map((p) => p.id));
  for (const m of unified) {
    if (connectedSet.has(m.cliProvider)) push(m);
  }
  for (const m of unified) {
    if (availSet.has(m.cliProvider)) push(m);
  }
  for (const m of unified) push(m);
  for (const m of DEFAULT_MODELS_UI) push(m);
  datalist.innerHTML = entries
    .map((e) => `<option value="${esc(e.id)}"${e.hintLabel ? ` label="${esc(e.hintLabel)}"` : ""}></option>`)
    .join("");
}

let _modelsAndProvidersLoadPromise = null;

function isRicherAgyCatalog(candidate = [], existing = []) {
  if (!Array.isArray(candidate) || candidate.length === 0) return false;
  if (!Array.isArray(existing) || existing.length === 0) return true;
  const candHasEffort = candidate.some((m) => Boolean(m?.effort));
  const existHasEffort = existing.some((m) => Boolean(m?.effort));
  if (existHasEffort && !candHasEffort) return false;
  if (candHasEffort && !existHasEffort) return true;
  return candidate.length >= existing.length;
}

function applyModelsAndProvidersPayload(mRes, pRes) {
  const prevModelsNorm = (Array.isArray(state.models) ? state.models : [])
    .map((m) => normalizeModelEntry(m, "agy"))
    .filter(Boolean);
  const prevAgyModels = prevModelsNorm.filter((m) => m.cliProvider === "agy");

  const nextDefaultRaw = String(
    pRes?.defaultProvider || mRes?.defaultProvider || pRes?.config?.providers?.defaultProvider || "",
  ).trim();
  if (nextDefaultRaw) {
    state.defaultProvider = normalizeCliProviderId(nextDefaultRaw);
  }
  if (pRes?.config && typeof pRes.config === "object") {
    state.config = pRes.config;
  } else if (mRes?.config && typeof mRes.config === "object") {
    state.config = mRes.config;
  }

  const hasExplicitModels = Array.isArray(mRes?.models);
  const mResModelsNorm = hasExplicitModels
    ? mRes.models.map((m) => normalizeModelEntry(m, "agy")).filter(Boolean)
    : [];
  const mResAgyModels = mResModelsNorm.filter((m) => m.cliProvider === "agy");

  const rawProviders = Array.isArray(pRes?.providers)
    ? pRes.providers
    : Array.isArray(pRes)
      ? pRes
      : Array.isArray(mRes?.providers)
        ? mRes.providers
        : null;

  let resolvedAgyModels = mResAgyModels.length > 0 ? mResAgyModels : prevAgyModels;

  if (rawProviders && rawProviders.length > 0) {
    const resolvedDef =
      state.defaultProvider ||
      normalizeCliProviderId(rawProviders.find((x) => x?.isDefault)?.id || state.config?.providers?.defaultProvider || "agy");
    if (!state.defaultProvider && resolvedDef) {
      state.defaultProvider = resolvedDef;
    }
    state.providers = rawProviders.map((p) => {
      const cli = normalizeCliProviderId(p?.id);
      const avail = p?.available !== false;
      const connected =
        typeof p?.connected === "boolean"
          ? p.connected
          : typeof p?.enabled === "boolean"
            ? p.enabled && avail
            : avail;
      let normModels = Array.isArray(p?.models)
        ? p.models.map((m) => normalizeModelEntry(m, cli)).filter(Boolean)
        : [];
      if (cli === "agy") {
        if (mResAgyModels.length > 0) {
          normModels = isRicherAgyCatalog(normModels, mResAgyModels) && normModels.length > mResAgyModels.length
            ? normModels
            : mResAgyModels;
          resolvedAgyModels = normModels;
        } else if (prevAgyModels.length > 0 && !isRicherAgyCatalog(normModels, prevAgyModels)) {
          normModels = prevAgyModels;
          resolvedAgyModels = prevAgyModels;
        } else if (normModels.length > 0) {
          resolvedAgyModels = normModels;
        }
      }
      const computedCount =
        cli === "agy" && normModels.length > 0
          ? normModels.length
          : Number.isFinite(Number(p?.modelCount))
            ? Number(p.modelCount)
            : normModels.length;
      return {
        ...p,
        id: cli,
        name: String(p?.name || getCliProviderDisplayName(cli)).trim(),
        available: avail,
        enabled: typeof p?.enabled === "boolean" ? p.enabled : connected,
        connected,
        isDefault: typeof p?.isDefault === "boolean" ? p.isDefault : cli === resolvedDef,
        binary: String(p?.binary || cli).trim(),
        binaryPath: String(p?.binaryPath || "").trim(),
        binPath: String(p?.binPath || "").trim(),
        codexHome: String(p?.codexHome || "").trim(),
        version: String(p?.version || "").trim(),
        defaultModel: String(p?.defaultModel || "").trim(),
        defaultEffort: String(p?.defaultEffort || "").trim().toLowerCase(),
        modelCount: computedCount,
        configSource: String(p?.configSource || "").trim(),
        catalogPath: String(p?.catalogPath || "").trim(),
        error: String(p?.error || "").trim(),
        models: normModels,
      };
    });
  }

  const byKey = new Map();
  const push = (raw, fallbackCli = "agy") => {
    const norm = normalizeModelEntry(raw, fallbackCli);
    if (!norm) return;
    const key = `${norm.cliProvider}::${norm.id}`;
    byKey.set(key, mergeNormalizedModelEntry(byKey.get(key), norm));
  };

  // Authoritative agy list (preserves rich dynamic agy models against static preset overwrites)
  for (const m of resolvedAgyModels) push(m, "agy");

  if (hasExplicitModels) {
    for (const m of mResModelsNorm) {
      if (m.cliProvider !== "agy") push(m, m.cliProvider);
    }
    if (Array.isArray(state.providers)) {
      for (const p of state.providers) {
        if (p.id !== "agy" && isProviderConnected(p) && Array.isArray(p?.models)) {
          for (const m of p.models) push(m, p.id);
        }
      }
    }
  } else {
    const refreshedNonAgySet = new Set(
      (Array.isArray(state.providers) ? state.providers : [])
        .filter((p) => p.id !== "agy")
        .map((p) => p.id),
    );
    for (const m of prevModelsNorm) {
      if (m.cliProvider !== "agy" && !refreshedNonAgySet.has(m.cliProvider)) {
        push(m, m.cliProvider);
      }
    }
    if (Array.isArray(state.providers)) {
      for (const p of state.providers) {
        if (p.id !== "agy" && isProviderConnected(p) && Array.isArray(p?.models)) {
          for (const m of p.models) push(m, p.id);
        }
      }
    }
  }

  if (hasExplicitModels || byKey.size > 0) {
    state.models = [...byKey.values()];
  }

  syncSettingsModelSuggestions();
  populateInviteRoleProviderSelect();
  syncInviteRoleModelSuggestions();
  renderSettingsCliProvidersSection();
}

async function loadModelsAndProvidersCatalog({ force = false } = {}) {
  if (!force && _modelsAndProvidersLoadPromise) {
    return _modelsAndProvidersLoadPromise;
  }
  const providersUrl = force ? "/api/providers?refresh=1" : "/api/providers";
  const modelsUrl = force ? "/api/models?refresh=1&provider=all" : "/api/models?provider=all";
  const req = Promise.all([
    api(modelsUrl).catch(() => null),
    api(providersUrl).catch(() => null),
  ])
    .then(([mRes, pRes]) => {
      applyModelsAndProvidersPayload(mRes, pRes);
      scheduleUiFlush({ workspace: true });
      return { models: state.models, providers: state.providers, defaultProvider: getDefaultCliProviderId() };
    })
    .finally(() => {
      if (_modelsAndProvidersLoadPromise === req) _modelsAndProvidersLoadPromise = null;
    });
  _modelsAndProvidersLoadPromise = req;
  return req;
}

async function detectCliProviders({ silent = false, providerId = "", binPath = "", codexHome = "" } = {}) {
  if (state.cliProvidersUi.detecting && silent) {
    renderSettingsCliProvidersSection();
    return state.providers;
  }
  state.cliProvidersUi.detecting = true;
  renderSettingsCliProvidersSection();
  try {
    const body = {};
    if (providerId) body.providerId = normalizeCliProviderId(providerId);
    if (binPath !== undefined && binPath !== "") body.binPath = String(binPath).trim();
    if (codexHome !== undefined && codexHome !== "") body.codexHome = String(codexHome).trim();
    const res = await api("/api/providers/detect", {
      method: "POST",
      body: JSON.stringify(body),
    });
    applyModelsAndProvidersPayload(null, res);
    scheduleUiFlush({ workspace: true });
    if (!silent) {
      const availCount = getSortedProvidersList().filter((p) => p.available !== false).length;
      showToast(`检测完成：发现 ${availCount} 个可用本地 CLI`);
    }
    return state.providers;
  } catch (err) {
    if (!silent) {
      showToast(`检测本地 CLI 失败: ${err.message}`, true);
    }
    return state.providers;
  } finally {
    state.cliProvidersUi.detecting = false;
    renderSettingsCliProvidersSection();
  }
}

async function connectCliProvider(providerId, options = {}) {
  const id = normalizeCliProviderId(providerId);
  if (!id || state.cliProvidersUi.busyIds.has(id)) return { ok: false };
  state.cliProvidersUi.busyIds.add(id);
  renderSettingsCliProvidersSection();
  try {
    const body = {};
    if ("binPath" in options) body.binPath = String(options.binPath || "").trim();
    if ("codexHome" in options) body.codexHome = String(options.codexHome || "").trim();
    if ("defaultModel" in options && options.defaultModel) body.defaultModel = String(options.defaultModel).trim();
    if ("defaultEffort" in options && options.defaultEffort) body.defaultEffort = String(options.defaultEffort).trim();
    if (options.setAsDefault) body.setAsDefault = true;

    const res = await api(`/api/providers/${encodeURIComponent(id)}/connect`, {
      method: "POST",
      body: JSON.stringify(body),
    });
    applyModelsAndProvidersPayload(res, res);
    state.cliProvidersUi.expandedPaths.delete(id);
    state.cliProvidersUi.draftPaths.delete(id);
    scheduleUiFlush({ workspace: true });
    const count =
      Number.isFinite(Number(res?.provider?.modelCount))
        ? Number(res.provider.modelCount)
        : Array.isArray(res?.provider?.models)
          ? res.provider.models.length
          : getModelCatalogForProvider(id).length;
    const isPathUpdate = Boolean(options._isPathUpdate);
    showToast(
      isPathUpdate
        ? `已保存 ${getCliProviderDisplayName(id)} 路径配置${count > 0 ? `（${count} 个模型）` : ""}`
        : `已接入 ${getCliProviderDisplayName(id)}${count > 0 ? `，导入 ${count} 个模型` : ""}`,
    );
    return { ok: true, res };
  } catch (err) {
    showToast(`接入 ${getCliProviderDisplayName(id)} 失败: ${err.message}`, true);
    return { ok: false, error: err };
  } finally {
    state.cliProvidersUi.busyIds.delete(id);
    renderSettingsCliProvidersSection();
  }
}

async function disconnectCliProvider(providerId) {
  const id = normalizeCliProviderId(providerId);
  if (!id || id === "agy" || state.cliProvidersUi.busyIds.has(id)) return { ok: false };
  state.cliProvidersUi.busyIds.add(id);
  renderSettingsCliProvidersSection();
  try {
    const res = await api(`/api/providers/${encodeURIComponent(id)}/disconnect`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    applyModelsAndProvidersPayload(res, res);
    state.cliProvidersUi.expandedModels.delete(id);
    state.cliProvidersUi.expandedPaths.delete(id);
    if (normalizeCliProviderId(state.newChat.provider) === id) {
      const nextDef = getDefaultCliProviderId();
      state.newChat.provider = nextDef === "agy" ? "" : nextDef;
      state.newChat.model = "";
      state.newChat.effort = "";
      savePref("workbench_new_chat_provider", state.newChat.provider);
      savePref("workbench_new_chat_model", "");
      savePref("workbench_new_chat_effort", "");
    }
    scheduleUiFlush({ workspace: true });
    showToast(`已停用 ${getCliProviderDisplayName(id)}`);
    return { ok: true, res };
  } catch (err) {
    showToast(`停用 ${getCliProviderDisplayName(id)} 失败: ${err.message}`, true);
    return { ok: false, error: err };
  } finally {
    state.cliProvidersUi.busyIds.delete(id);
    renderSettingsCliProvidersSection();
  }
}

async function setDefaultCliProvider(providerId) {
  const id = normalizeCliProviderId(providerId);
  if (!id || state.cliProvidersUi.busyIds.has(id)) return { ok: false };
  state.cliProvidersUi.busyIds.add(id);
  renderSettingsCliProvidersSection();
  try {
    const res = await api(`/api/providers/${encodeURIComponent(id)}/default`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    const nextDef = normalizeCliProviderId(res?.defaultProvider || id);
    applyModelsAndProvidersPayload(null, { ...res, defaultProvider: nextDef });
    // Sync New Chat provider preference and clear stale cross-engine model override
    const prevNewModel = String(state.newChat.model || "").trim();
    const nextCatalog = getModelCatalogForProvider(nextDef);
    state.newChat.provider = nextDef;
    savePref("workbench_new_chat_provider", nextDef);
    if (prevNewModel && !nextCatalog.some((m) => m.id === prevNewModel || m.baseId === prevNewModel)) {
      state.newChat.model = "";
      state.newChat.effort = "";
      savePref("workbench_new_chat_model", "");
      savePref("workbench_new_chat_effort", "");
    }
    scheduleUiFlush({ workspace: true });
    showToast(`已将 ${getCliProviderDisplayName(nextDef)} 设为默认引擎`);
    return { ok: true, res };
  } catch (err) {
    showToast(`设置默认引擎失败: ${err.message}`, true);
    return { ok: false, error: err };
  } finally {
    state.cliProvidersUi.busyIds.delete(id);
    renderSettingsCliProvidersSection();
  }
}

function getSettingsCliProvidersRenderList() {
  const existing = getSortedProvidersList();
  const byId = new Map(existing.map((p) => [p.id, p]));
  const defId = getDefaultCliProviderId();
  for (const baseId of CLI_PROVIDER_ORDER) {
    if (!byId.has(baseId)) {
      byId.set(baseId, {
        id: baseId,
        name: getCliProviderDisplayName(baseId),
        available: baseId === "agy",
        enabled: baseId === "agy",
        connected: baseId === "agy",
        isDefault: baseId === defId,
        binary: baseId,
        binaryPath: "",
        binPath: "",
        codexHome: "",
        version: "",
        defaultModel: "",
        defaultEffort: "",
        modelCount: 0,
        configSource: "",
        catalogPath: "",
        error: baseId === "agy" ? "" : "尚未检测到该 CLI",
        models: [],
      });
    }
  }
  return [...byId.values()].sort((a, b) => {
    const ia = CLI_PROVIDER_ORDER.indexOf(a.id);
    const ib = CLI_PROVIDER_ORDER.indexOf(b.id);
    if (ia !== -1 || ib !== -1) return (ia === -1 ? 99 : ia) - (ib === -1 ? 99 : ib);
    return a.id.localeCompare(b.id);
  });
}

function renderSettingsCliProvidersSection() {
  const listEl = document.getElementById("cliProvidersList");
  const detectBtn = document.getElementById("btnDetectCliProviders");
  if (detectBtn) {
    detectBtn.disabled = Boolean(state.cliProvidersUi.detecting);
    detectBtn.textContent = state.cliProvidersUi.detecting ? "检测中..." : "重新检测";
  }
  if (!listEl) return;

  const hasRealProviders = Array.isArray(state.providers) && state.providers.length > 0;
  const isInitialDetecting = !hasRealProviders && Boolean(state.cliProvidersUi.detecting);
  const providers = getSettingsCliProvidersRenderList();
  const html = providers
    .map((p) => {
      const id = p.id;
      const displayName = getCliProviderDisplayName(id);
      const isPendingFirstDetect = isInitialDetecting && id !== "agy";
      const avail = !isPendingFirstDetect && p.available !== false;
      const connected = !isPendingFirstDetect && isProviderConnected(p);
      const isDef = isProviderDefault(p);
      const isBusy = state.cliProvidersUi.busyIds.has(id);
      const pathOpen = !isPendingFirstDetect && state.cliProvidersUi.expandedPaths.has(id);
      const modelsOpen = !isPendingFirstDetect && state.cliProvidersUi.expandedModels.has(id);

      const dotCls = isPendingFirstDetect
        ? "is-missing"
        : connected
          ? "is-connected"
          : avail
            ? "is-detected"
            : "is-missing";
      const statusText = isPendingFirstDetect
        ? "检测中..."
        : connected
          ? "已接入"
          : avail
            ? "已检测到 · 未接入"
            : "未安装";

      const families = getModelFamilies(id);
      const modelCount =
        id === "agy" && families.length > 0
          ? families.length
          : Number.isFinite(Number(p.modelCount)) && Number(p.modelCount) > 0
            ? Number(p.modelCount)
            : Array.isArray(p.models) && p.models.length > 0
              ? p.models.length
              : families.length;

      const verShort = formatCliVersionShort(p.version);
      const resolvedBinPath = p.binaryPath || p.binPath || "";
      const defModelId = p.defaultModel || getProviderDefaultModel(id);
      const defModelEntry = families.find((f) => f.baseId === defModelId || f.variants.some((v) => v.id === defModelId));
      const defModelLabel = defModelEntry?.baseLabel || defModelId;
      const defEffortLabel = p.defaultEffort ? EFFORT_LABELS[p.defaultEffort] || p.defaultEffort : "";

      const metaLines = [];
      if (isPendingFirstDetect) {
        metaLines.push('<div class="cli-provider-meta-line">正在扫描本机安装与配置文件...</div>');
      } else if (avail) {
        const line1Parts = [];
        if (verShort) line1Parts.push(`<span>${esc(verShort)}</span>`);
        if (modelCount > 0 || defModelLabel) {
          const modelSummary = [
            modelCount > 0 ? `${modelCount} 个模型` : "",
            defModelLabel ? `默认 ${defModelLabel}${defEffortLabel ? ` (${defEffortLabel})` : ""}` : "",
          ]
            .filter(Boolean)
            .join(" · ");
          if (modelSummary) line1Parts.push(`<span>${esc(modelSummary)}</span>`);
        }
        if (line1Parts.length) {
          metaLines.push(`<div class="cli-provider-meta-line">${line1Parts.join('<span class="cli-meta-sep" aria-hidden="true">·</span>')}</div>`);
        }
        const pathParts = [];
        if (resolvedBinPath) {
          pathParts.push(`<span class="cli-provider-path mono" title="可执行文件：${esc(resolvedBinPath)}">${esc(resolvedBinPath)}</span>`);
        }
        const sourceText = p.configSource || p.catalogPath || p.codexHome || "";
        if (sourceText) {
          pathParts.push(`<span class="cli-provider-source mono" title="配置来源：${esc(sourceText)}">来源 ${esc(sourceText)}</span>`);
        }
        if (pathParts.length) {
          metaLines.push(`<div class="cli-provider-meta-line is-paths">${pathParts.join('<span class="cli-meta-sep" aria-hidden="true">·</span>')}</div>`);
        }
      } else {
        const errText = p.error || "未检测到可执行文件，可手动指定本地路径";
        metaLines.push(`<div class="cli-provider-meta-line is-error-note" title="${esc(errText)}">${esc(errText)}</div>`);
      }

      let actionsHtml = "";
      if (isPendingFirstDetect) {
        actionsHtml = "";
      } else if (avail && !connected) {
        actionsHtml = `
          <button type="button" class="btn btn-primary btn-xs" data-cli-connect="${esc(id)}"${isBusy ? " disabled" : ""}>${isBusy ? "接入中..." : "一键接入"}</button>
          <button type="button" class="btn btn-ghost btn-xs${pathOpen ? " is-active" : ""}" data-cli-toggle-path="${esc(id)}">自定义路径</button>`;
      } else if (connected) {
        actionsHtml = `
          ${!isDef ? `<button type="button" class="btn btn-secondary btn-xs" data-cli-set-default="${esc(id)}"${isBusy ? " disabled" : ""}>设为默认</button>` : ""}
          <button type="button" class="btn btn-ghost btn-xs${modelsOpen ? " is-active" : ""}" data-cli-toggle-models="${esc(id)}">模型列表 (${modelCount})</button>
          <button type="button" class="btn btn-ghost btn-xs${pathOpen ? " is-active" : ""}" data-cli-toggle-path="${esc(id)}">路径配置</button>
          ${id !== "agy" ? `<button type="button" class="btn btn-ghost btn-xs cli-btn-disconnect" data-cli-disconnect="${esc(id)}"${isBusy ? " disabled" : ""}>停用</button>` : ""}`;
      } else {
        actionsHtml = `
          <button type="button" class="btn btn-secondary btn-xs${pathOpen ? " is-active" : ""}" data-cli-toggle-path="${esc(id)}">指定路径</button>`;
      }

      const draft = state.cliProvidersUi.draftPaths.get(id) || {
        binPath: p.binPath || "",
        codexHome: p.codexHome || "",
      };

      const pathDrawerHtml = pathOpen
        ? `<div class="cli-provider-drawer" data-cli-path-form="${esc(id)}">
             <div class="${id === "codex" ? "form-row-2" : ""}">
               <div class="field-group">
                 <label class="field-label">CLI 可执行文件路径（留空自动探测）</label>
                 <input type="text" class="input mono" data-cli-bin-input="${esc(id)}" value="${esc(draft.binPath || "")}" placeholder="${esc(resolvedBinPath || `/usr/local/bin/${p.binary || id}`)}" />
               </div>
               ${
                 id === "codex"
                   ? `<div class="field-group">
                        <label class="field-label">Codex 配置目录 CODEX_HOME（可选）</label>
                        <input type="text" class="input mono" data-cli-codex-home-input="${esc(id)}" value="${esc(draft.codexHome || "")}" placeholder="留空默认 ~/.codex" />
                      </div>`
                   : ""
               }
             </div>
             <div class="cli-provider-drawer-actions">
               <button type="button" class="btn btn-ghost btn-xs" data-cli-close-path="${esc(id)}">取消</button>
               <button type="button" class="btn btn-primary btn-xs" data-cli-save-path="${esc(id)}" data-cli-is-connected="${connected ? "1" : "0"}"${isBusy ? " disabled" : ""}>${isBusy ? "处理中..." : connected ? "保存路径" : "检测并接入"}</button>
             </div>
           </div>`
        : "";

      let modelsPanelHtml = "";
      if (modelsOpen) {
        if (families.length === 0) {
          modelsPanelHtml = `<div class="cli-provider-models-panel"><div class="cli-model-preview-empty">暂未发现模型，可点击右上角「重新检测」扫描本地配置</div></div>`;
        } else {
          const rowsHtml = families
            .map((f) => {
              const effList =
                f.effortMode === "flag"
                  ? sortEffortLevels(f.supportedEfforts || [])
                  : sortEffortLevels((f.variants || []).map((v) => v.effort).filter(Boolean));
              const effText = effList.length
                ? effList.map((lv) => SHORT_EFFORT_LABELS[lv] || lv).join(" / ")
                : "";
              const showId = f.baseId && f.baseId !== f.baseLabel;
              return `<div class="cli-model-preview-row" title="${esc([f.baseId, f.description].filter(Boolean).join(" — "))}">
                <div class="cli-model-preview-main">
                  <span class="cli-model-preview-name">${esc(f.baseLabel)}</span>
                  ${showId ? `<span class="cli-model-preview-id mono">${esc(f.baseId)}</span>` : ""}
                  ${f.isDefault ? '<span class="cli-model-preview-default">默认</span>' : ""}
                </div>
                ${effText ? `<span class="cli-model-preview-efforts mono">${esc(effText)}</span>` : ""}
              </div>`;
            })
            .join("");
          modelsPanelHtml = `<div class="cli-provider-models-panel">${rowsHtml}</div>`;
        }
      }

      return `
        <div class="cli-provider-row${connected ? " is-connected" : ""}${!avail ? " is-missing" : ""}" data-cli-provider-row="${esc(id)}">
          <div class="cli-provider-main">
            <div class="cli-provider-info">
              <div class="cli-provider-title-row">
                <span class="cli-provider-name">${esc(displayName)}</span>
                <span class="cli-provider-dot ${dotCls}" aria-hidden="true"></span>
                <span class="cli-provider-status">${esc(statusText)}</span>
                ${isDef ? '<span class="cli-provider-default-label">默认</span>' : ""}
              </div>
              <div class="cli-provider-meta">${metaLines.join("")}</div>
            </div>
            <div class="cli-provider-actions">${actionsHtml}</div>
          </div>
          ${pathDrawerHtml}
          ${modelsPanelHtml}
        </div>`;
    })
    .join("");

  listEl.innerHTML = html;

  // Bind row interactions
  listEl.querySelectorAll("[data-cli-connect]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-cli-connect");
      if (pid) void connectCliProvider(pid);
    });
  });

  listEl.querySelectorAll("[data-cli-set-default]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-cli-set-default");
      if (pid) void setDefaultCliProvider(pid);
    });
  });

  listEl.querySelectorAll("[data-cli-disconnect]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-cli-disconnect");
      if (pid) void disconnectCliProvider(pid);
    });
  });

  listEl.querySelectorAll("[data-cli-toggle-models]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-cli-toggle-models");
      if (!pid) return;
      if (state.cliProvidersUi.expandedModels.has(pid)) {
        state.cliProvidersUi.expandedModels.delete(pid);
      } else {
        state.cliProvidersUi.expandedModels.add(pid);
      }
      renderSettingsCliProvidersSection();
    });
  });

  listEl.querySelectorAll("[data-cli-toggle-path]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-cli-toggle-path");
      if (!pid) return;
      if (state.cliProvidersUi.expandedPaths.has(pid)) {
        state.cliProvidersUi.expandedPaths.delete(pid);
      } else {
        state.cliProvidersUi.expandedPaths.add(pid);
        if (!state.cliProvidersUi.draftPaths.has(pid)) {
          const pInfo = getProviderInfo(pid);
          state.cliProvidersUi.draftPaths.set(pid, {
            binPath: pInfo?.binPath || "",
            codexHome: pInfo?.codexHome || "",
          });
        }
      }
      renderSettingsCliProvidersSection();
      if (state.cliProvidersUi.expandedPaths.has(pid)) {
        setTimeout(() => listEl.querySelector(`[data-cli-bin-input="${CSS.escape(pid)}"]`)?.focus(), 10);
      }
    });
  });

  listEl.querySelectorAll("[data-cli-close-path]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-cli-close-path");
      if (!pid) return;
      state.cliProvidersUi.expandedPaths.delete(pid);
      state.cliProvidersUi.draftPaths.delete(pid);
      renderSettingsCliProvidersSection();
    });
  });

  listEl.querySelectorAll("[data-cli-bin-input]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const pid = inp.getAttribute("data-cli-bin-input");
      if (!pid) return;
      const prev = state.cliProvidersUi.draftPaths.get(pid) || {};
      state.cliProvidersUi.draftPaths.set(pid, { ...prev, binPath: inp.value });
    });
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const pid = inp.getAttribute("data-cli-bin-input");
        listEl.querySelector(`[data-cli-save-path="${CSS.escape(pid)}"]`)?.click();
      }
    });
  });

  listEl.querySelectorAll("[data-cli-codex-home-input]").forEach((inp) => {
    inp.addEventListener("input", () => {
      const pid = inp.getAttribute("data-cli-codex-home-input");
      if (!pid) return;
      const prev = state.cliProvidersUi.draftPaths.get(pid) || {};
      state.cliProvidersUi.draftPaths.set(pid, { ...prev, codexHome: inp.value });
    });
    inp.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const pid = inp.getAttribute("data-cli-codex-home-input");
        listEl.querySelector(`[data-cli-save-path="${CSS.escape(pid)}"]`)?.click();
      }
    });
  });

  listEl.querySelectorAll("[data-cli-save-path]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const pid = btn.getAttribute("data-cli-save-path");
      if (!pid) return;
      const isConnected = btn.getAttribute("data-cli-is-connected") === "1";
      const binVal = listEl.querySelector(`[data-cli-bin-input="${CSS.escape(pid)}"]`)?.value?.trim() || "";
      const codexHomeEl = listEl.querySelector(`[data-cli-codex-home-input="${CSS.escape(pid)}"]`);
      const opts = { binPath: binVal, _isPathUpdate: isConnected };
      if (codexHomeEl) opts.codexHome = codexHomeEl.value.trim();
      void connectCliProvider(pid, opts);
    });
  });
}

function fmtBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function shortDirLabel(cwdPath) {
  const p = String(cwdPath || "").trim().replace(/\/+$/, "");
  if (!p) return "未设置目录";
  const parts = p.split("/").filter(Boolean);
  return parts[parts.length - 1] || p;
}

function formatCompactCwdPath(cwdPath) {
  const clean = String(cwdPath || "").trim().replace(/\/+$/, "");
  if (!clean) return "";
  return clean.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~") || clean;
}

function getDraftAttachments(draftKey) {
  return state.draftAttachments.get(draftKey) || [];
}

function setDraftAttachments(draftKey, list) {
  if (!list || !list.length) state.draftAttachments.delete(draftKey);
  else state.draftAttachments.set(draftKey, list);
}

function pushInputHistory(draftKey, text) {
  const clean = String(text || "").trim();
  if (!clean) return;
  const list = state.inputHistory.get(draftKey) || [];
  if (list[list.length - 1] !== clean) {
    list.push(clean);
    if (list.length > 30) list.shift();
  }
  state.inputHistory.set(draftKey, list);
  state.inputHistoryCursor.set(draftKey, list.length);
}

function openImageLightbox(url, name = "图片预览") {
  let lb = document.getElementById("t3ImageLightbox");
  if (!lb) {
    lb = document.createElement("div");
    lb.id = "t3ImageLightbox";
    lb.className = "t3-lightbox hidden";
    lb.innerHTML = `
      <div class="t3-lightbox-inner">
        <div class="t3-lightbox-head">
          <span class="t3-lightbox-title"></span>
          <button type="button" class="icon-btn" data-close-lightbox aria-label="关闭">${SVG.close}</button>
        </div>
        <img class="t3-lightbox-img" alt="" />
      </div>`;
    lb.addEventListener("click", (ev) => {
      if (ev.target === lb || ev.target.closest("[data-close-lightbox]")) {
        lb.classList.add("hidden");
        window.AgentWorkbench?.syncNativeBrowserBounds?.({ force: true });
      }
    });
    document.body.appendChild(lb);
  }
  lb.querySelector(".t3-lightbox-title").textContent = name || "图片预览";
  const img = lb.querySelector(".t3-lightbox-img");
  img.src = url;
  img.alt = name || "";
  window.AgentWorkbench?.hideNativeBrowserImmediately?.();
  lb.classList.remove("hidden");
}

function renderMessageAttachmentsHtml(attachments) {
  const list = Array.isArray(attachments) ? attachments.filter(Boolean) : [];
  if (!list.length) return "";
  return `
    <div class="t3-msg-attachments">
      ${list
        .map((a) => {
          if (a.kind === "chat_ref") {
            if (window.WorkbenchChatRefPicker?.renderMessageCardHtml) {
              return window.WorkbenchChatRefPicker.renderMessageCardHtml(a, esc);
            }
            const cid = a.chatId || a.id || "";
            return `
            <button type="button" class="t3-msg-att-chat-ref${a.status === "archived" ? " is-archived" : ""}" data-open-chat-ref="${esc(cid)}" data-chat-id="${esc(cid)}">
              <span class="t3-msg-att-chat-ref-icon" aria-hidden="true">${SVG.refChat}</span>
              <span class="t3-msg-att-chat-ref-body">
                <span class="t3-msg-att-chat-ref-top">
                  <span class="t3-msg-att-chat-ref-title">${esc(a.title || a.name || cid || "引用对话")}</span>
                  ${a.status === "archived" ? '<span class="t3-msg-att-chat-ref-badge is-archived">已归档</span>' : ""}
                </span>
              </span>
            </button>`;
          }
          if (a.kind === "element") {
            const el = a.element || a;
            const tag = el.tagName ? `<${el.tagName}>` : "";
            const sel = el.selector || a.name || "页面元素";
            const note = el.userNote || "";
            const shotUrl = a.screenshotUrl || a.url || "";
            const thumb = shotUrl
              ? `<img class="t3-msg-att-element-thumb" src="${esc(shotUrl)}" alt="${esc(sel)}" data-preview-img="${esc(shotUrl)}" data-preview-name="${esc(a.name || sel)}" loading="lazy" />`
              : "";
            return `
            <div class="t3-msg-att-element" title="${esc(`${sel}\n${el.pageUrl || ""}\n${note}`)}">
              ${thumb}
              <div class="t3-msg-att-element-body">
                <span class="t3-msg-att-element-sel">${esc(tag ? `${tag} ${sel}` : sel)}</span>
                ${note ? `<span class="t3-msg-att-element-note">${esc(note)}</span>` : ""}
                ${el.pageUrl ? `<span class="t3-msg-att-element-url">${esc(el.pageUrl)}</span>` : ""}
              </div>
            </div>`;
          }
          if (a.kind === "image" && a.url) {
            return `
            <button type="button" class="t3-msg-att-img-btn" data-preview-img="${esc(a.url)}" data-preview-name="${esc(a.name || "图片")}" title="点击查看大图：${esc(a.name || "")}">
              <img src="${esc(a.url)}" alt="${esc(a.name || "图片")}" loading="lazy" />
              <span class="t3-msg-att-img-cap">${esc(a.name || "图片")}</span>
            </button>`;
          }
          const icon = a.kind === "folder" ? SVG.folder : a.kind === "text" ? SVG.fileText : SVG.file;
          const meta = [a.lines ? `${a.lines} 行` : "", a.size ? fmtBytes(a.size) : ""].filter(Boolean).join(" · ");
          return `
          <span class="t3-msg-att-pill" title="${esc(a.path || a.name || "")}">
            ${icon}
            <span class="t3-msg-att-name">${esc(a.name || "附件")}</span>
            ${meta ? `<span class="t3-msg-att-meta">${esc(meta)}</span>` : ""}
          </span>`;
        })
        .join("")}
    </div>`;
}

function bindImagePreviewClicks(root) {
  if (!root) return;
  root.querySelectorAll("[data-preview-img]").forEach((btn) => {
    if (btn.dataset.boundPreview) return;
    btn.dataset.boundPreview = "1";
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openImageLightbox(btn.getAttribute("data-preview-img"), btn.getAttribute("data-preview-name"));
    });
  });
}

function normalizeClientChatRef(item) {
  if (!item) return null;
  if (window.WorkbenchChatRefPicker?.toChatRefAttachment) {
    return window.WorkbenchChatRefPicker.toChatRefAttachment(item);
  }
  const chatId = String(item.chatId || item.id || "").trim();
  if (!chatId) return null;
  return {
    id: item.kind === "chat_ref" && item.id ? String(item.id) : `ref_${chatId}`,
    kind: "chat_ref",
    chatId,
    title: String(item.title || item.name || chatId).trim().slice(0, 200),
    name: String(item.name || item.title || chatId).trim().slice(0, 200),
    status: item.status === "archived" || item.archived === true ? "archived" : "active",
    updatedAt: Number(item.updatedAt || 0) || 0,
    memberCount: Number(item.memberCount || (Array.isArray(item.members) ? item.members.length : 0)) || 0,
    messageCount: Number(item.messageCount || (Array.isArray(item.timeline) ? item.timeline.length : 0)) || 0,
    defaultCwd: String(item.defaultCwd || "").trim(),
    previewSnippet: String(item.previewSnippet || item.lastPreview || item.lastMessagePreview?.text || "").trim().slice(0, 300),
    note: String(item.note || "").trim().slice(0, 500),
    filePath: String(item.filePath || "").trim(),
  };
}

function toggleDraftChatRefAttachment(draftKey, refItem, isSelected, t3Ctrl) {
  const ref = normalizeClientChatRef(refItem);
  if (!ref) return false;
  const cur = [...getDraftAttachments(draftKey)];
  const existingIdx = cur.findIndex((a) => a && a.kind === "chat_ref" && a.chatId === ref.chatId);
  if (isSelected) {
    if (existingIdx >= 0) {
      cur[existingIdx] = ref;
    } else if (cur.length < 20) {
      cur.push(ref);
    } else {
      showToast("单条消息最多附加 20 个附件 / 引用", true);
      return false;
    }
  } else if (existingIdx >= 0) {
    cur.splice(existingIdx, 1);
  }
  setDraftAttachments(draftKey, cur);
  t3Ctrl?.refreshAttachments?.();
  return true;
}

function openChatRefPickerForDraft({ draftKey, excludeChatId = "", container, t3Ctrl, initialQuery = "" }) {
  if (!window.WorkbenchChatRefPicker?.open) {
    showToast("引用对话选择器未加载", true);
    return;
  }
  const selectedChatIds = new Set(
    getDraftAttachments(draftKey)
      .filter((a) => a && a.kind === "chat_ref" && a.chatId)
      .map((a) => a.chatId),
  );
  window.AgentWorkbench?.hideNativeBrowserImmediately?.();
  window.WorkbenchChatRefPicker.open({
    excludeChatId,
    selectedChatIds,
    getChats: () => state.chats,
    apiFn: api,
    fmtShortAgo,
    includeArchived: true,
    initialQuery,
    onToggleSelect: (refAtt, isSelected) =>
      toggleDraftChatRefAttachment(draftKey, refAtt, isSelected, t3Ctrl),
    onClose: () => {
      window.AgentWorkbench?.syncNativeBrowserBounds?.({ force: true });
      container?.querySelector?.("[data-composer-input]")?.focus();
    },
  });
}

async function navigateToReferencedChat(chatId) {
  const cid = String(chatId || "").trim();
  if (!cid) return;
  const existing = state.chats.find((c) => c.id === cid);
  if (existing) {
    navigateTo({ kind: "chat", id: cid }, { force: true });
    return;
  }
  try {
    const res = await api(`/api/chats/${encodeURIComponent(cid)}`);
    if (res?.chat) {
      upsertChatInState(res.chat);
      navigateTo({ kind: "chat", id: res.chat.id }, { force: true });
      return;
    }
  } catch {}
  showToast("被引用的对话不存在或已删除", true);
}

function bindChatRefClicks(root) {
  if (!root) return;
  root.querySelectorAll("[data-open-chat-ref]").forEach((btn) => {
    if (btn.dataset.boundChatRef) return;
    btn.dataset.boundChatRef = "1";
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const cid = btn.getAttribute("data-open-chat-ref") || btn.getAttribute("data-chat-id") || "";
      void navigateToReferencedChat(cid);
    });
  });
}

function filterLocalChatsForMention(query, excludeChatId = "", limit = 6) {
  const trimmed = String(query || "").trim();
  const terms = trimmed ? trimmed.toLowerCase().split(/\s+/).filter(Boolean) : [];
  const scored = [];
  for (const c of state.chats || []) {
    if (!c?.id || (excludeChatId && c.id === excludeChatId)) continue;
    const title = String(c.title || c.id || "").trim();
    const updatedAt = Number(c.updatedAt || c.lastMessagePreview?.ts || c.createdAt || 0) || 0;
    if (!terms.length) {
      scored.push({ chat: c, score: 0, updatedAt });
      continue;
    }
    const titleLower = title.toLowerCase();
    const preview = String(c.lastMessagePreview?.text || c.lastPreview || "").toLowerCase();
    const metaBlob = [
      c.id,
      c.defaultCwd || "",
      c.permissionMode || "",
      Array.isArray(c.pendingPermissions) ? c.pendingPermissions.map((p) => p?.id || "").join(",") : "",
      getLinkedSession(c)?.sessionTitle || "",
      ...(Array.isArray(c.members) ? c.members.map((m) => `${m?.label || ""} ${m?.roleTag || ""}`) : []),
    ]
      .join(" ")
      .toLowerCase();

    let titleHits = 0;
    let metaHits = 0;
    let previewHits = 0;
    let matchedAll = true;
    for (const term of terms) {
      const inT = titleLower.includes(term);
      const inM = metaBlob.includes(term);
      const inP = preview.includes(term);
      if (inT) titleHits++;
      if (inM) metaHits++;
      if (inP) previewHits++;
      if (!inT && !inM && !inP) {
        matchedAll = false;
        break;
      }
    }
    if (!matchedAll) continue;
    scored.push({ chat: c, score: titleHits * 100 + metaHits * 30 + previewHits * 15, updatedAt });
  }
  scored.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
  return scored.slice(0, limit).map(({ chat }) => ({
    kind: "chat_ref",
    chatId: chat.id,
    ref: normalizeClientChatRef(chat),
    archived: chat.status === "archived",
    snippetText: "",
  }));
}

function mergeRemoteChatsForMention(remoteResults, localItems, excludeChatId = "", limit = 6) {
  const localMap = new Map((state.chats || []).map((c) => [c.id, c]));
  const seen = new Set();
  const out = [];
  for (const r of Array.isArray(remoteResults) ? remoteResults : []) {
    if (!r || (r.kind && r.kind !== "collab")) continue;
    const cid = String(r.chatId || r.id || "").trim();
    if (!cid || (excludeChatId && cid === excludeChatId) || seen.has(cid)) continue;
    seen.add(cid);
    const local = localMap.get(cid) || null;
    const firstSnippet = Array.isArray(r.snippets) && r.snippets.length > 0 ? r.snippets[0] : null;
    const combined = {
      ...(local || {}),
      ...r,
      id: cid,
      chatId: cid,
      status: r.archived === true || r.status === "archived" || local?.status === "archived" ? "archived" : "active",
      messageCount:
        Number(r.messageCount) > 0
          ? Number(r.messageCount)
          : Array.isArray(local?.timeline)
            ? local.timeline.length
            : Number(local?.messageCount || 0),
      memberCount:
        Number(r.memberCount) > 0
          ? Number(r.memberCount)
          : Array.isArray(local?.members)
            ? local.members.length
            : 0,
      defaultCwd: String(r.defaultCwd || local?.defaultCwd || "").trim(),
      previewSnippet: firstSnippet?.text || r.lastPreview || local?.lastMessagePreview?.text || "",
    };
    const ref = normalizeClientChatRef(combined);
    if (!ref) continue;
    out.push({
      kind: "chat_ref",
      chatId: cid,
      ref,
      archived: ref.status === "archived",
      snippetText: firstSnippet?.text ? `${firstSnippet.author ? `${firstSnippet.author}: ` : ""}${firstSnippet.text}` : "",
    });
    if (out.length >= limit) break;
  }
  for (const item of localItems || []) {
    if (out.length >= limit) break;
    if (!item?.chatId || seen.has(item.chatId)) continue;
    seen.add(item.chatId);
    out.push(item);
  }
  return out;
}

function createChatMentionController({
  input,
  popover,
  draftKey,
  scopeKey,
  getChat = () => null,
  getCwd = () => "",
  getMembers = () => [],
  excludeChatId = "",
  getT3Ctrl = () => null,
  onAfterMemberSelect = null,
  onAfterChatRefSelect = null,
}) {
  let remoteTimer = null;
  let remoteSeq = 0;

  const cancelRemote = () => {
    if (remoteTimer) {
      clearTimeout(remoteTimer);
      remoteTimer = null;
    }
    remoteSeq += 1;
    window.WorkbenchFileMentionPicker?.cancelSearch?.(scopeKey);
  };

  const close = () => {
    cancelRemote();
    if (state.mentionMenu.chatId === scopeKey) {
      state.mentionMenu = { open: false, chatId: "", query: "", startIndex: -1, activeIndex: 0, items: [] };
    }
    if (popover) {
      popover.classList.add("hidden");
      popover.innerHTML = "";
    }
  };

  const selectItem = (entry) => {
    if (!input || !entry) return;
    const kind = entry.kind === "chat_ref" ? "chat_ref" : entry.kind === "file" ? "file" : "member";

    if (kind === "file") {
      const fileEntry = entry.entry || entry;
      const inlineRef =
        typeof window.WorkbenchFileMentionPicker?.formatInlineRef === "function"
          ? window.WorkbenchFileMentionPicker.formatInlineRef(fileEntry)
          : `@${fileEntry.relPath || fileEntry.path || fileEntry.name || ""}`;
      const val = input.value;
      const cursor = input.selectionStart ?? val.length;
      const startIdx = state.mentionMenu.startIndex;
      const insertText = inlineRef ? `${inlineRef} ` : "";
      let nextVal = val;
      let nextCursor = cursor;
      if (state.mentionMenu.open && state.mentionMenu.chatId === scopeKey && startIdx >= 0 && startIdx <= cursor) {
        nextVal = val.slice(0, startIdx) + insertText + val.slice(cursor);
        nextCursor = startIdx + insertText.length;
      } else if (insertText) {
        const prefix = val.slice(0, cursor);
        const needSpace = prefix.length > 0 && !/\s$/.test(prefix);
        const tok = `${needSpace ? " " : ""}${insertText}`;
        nextVal = prefix + tok + val.slice(cursor);
        nextCursor = prefix.length + tok.length;
      }
      input.value = nextVal;
      state.drafts.set(draftKey, nextVal);
      autoResizeTextarea(input);
      close();
      onAfterChatRefSelect?.();
      input.focus();
      try {
        input.setSelectionRange(nextCursor, nextCursor);
      } catch {}

      // Also attach file/folder chip to composer strip asynchronously
      if (window.WorkbenchFileMentionPicker?.attachFileEntry || window.WorkbenchFileMentionPicker?.buildFileAttachment) {
        const curAtts = getDraftAttachments(draftKey);
        const targetPath = String(fileEntry.path || fileEntry.relPath || "").trim();
        const already = targetPath && curAtts.some((a) => a && (a.path === targetPath || a.relPath === fileEntry.relPath));
        if (!already) {
          const attachPromise = window.WorkbenchFileMentionPicker.attachFileEntry
            ? window.WorkbenchFileMentionPicker.attachFileEntry(fileEntry, api)
            : Promise.resolve(window.WorkbenchFileMentionPicker.buildFileAttachment(fileEntry));
          void attachPromise.then((att) => {
            if (!att) return;
            const latest = getDraftAttachments(draftKey);
            if (!latest.some((a) => a && a.path && att.path && a.path === att.path)) {
              setDraftAttachments(draftKey, [...latest, att]);
              getT3Ctrl()?.refreshAttachments?.();
            }
          });
        }
      }
      return;
    }

    if (kind === "chat_ref") {
      const ref = normalizeClientChatRef(entry.ref || entry);
      if (!ref) {
        close();
        return;
      }
      const val = input.value;
      const cursor = input.selectionStart ?? val.length;
      const startIdx = state.mentionMenu.startIndex;
      let nextVal = val;
      let nextCursor = cursor;
      if (state.mentionMenu.open && state.mentionMenu.chatId === scopeKey && startIdx >= 0 && startIdx <= cursor) {
        const before = val.slice(0, startIdx);
        const after = val.slice(cursor);
        if (before.endsWith(" ") && after.startsWith(" ")) {
          nextVal = before + after.slice(1);
        } else {
          nextVal = before + after;
        }
        nextCursor = before.length;
      }
      input.value = nextVal;
      state.drafts.set(draftKey, nextVal);
      autoResizeTextarea(input);

      const already = getDraftAttachments(draftKey).some((a) => a && a.kind === "chat_ref" && a.chatId === ref.chatId);
      toggleDraftChatRefAttachment(draftKey, ref, true, getT3Ctrl());
      if (already) showToast(`已引用对话「${ref.title}」`);

      close();
      onAfterChatRefSelect?.();
      input.focus();
      try {
        input.setSelectionRange(nextCursor, nextCursor);
      } catch {}
      return;
    }

    const member = entry.member || entry;
    if (!member?.label) return;
    const val = input.value;
    const cursor = input.selectionStart ?? val.length;
    const startIdx = state.mentionMenu.startIndex;
    let nextVal;
    let nextCursor;
    const insertText = `@${member.label} `;
    if (state.mentionMenu.open && state.mentionMenu.chatId === scopeKey && startIdx >= 0 && startIdx <= cursor) {
      nextVal = val.slice(0, startIdx) + insertText + val.slice(cursor);
      nextCursor = startIdx + insertText.length;
    } else {
      const prefix = val.slice(0, cursor);
      const needSpace = prefix.length > 0 && !/\s$/.test(prefix);
      const token = `${needSpace ? " " : ""}${insertText}`;
      nextVal = prefix + token + val.slice(cursor);
      nextCursor = prefix.length + token.length;
    }
    const chat = getChat();
    if (chat?.id) {
      if (!state.chatSelectedMentions.has(chat.id)) state.chatSelectedMentions.set(chat.id, new Map());
      state.chatSelectedMentions.get(chat.id).set(member.label, {
        memberId: member.id,
        role: member.role,
        label: member.label,
      });
    }
    input.value = nextVal;
    state.drafts.set(draftKey, nextVal);
    autoResizeTextarea(input);
    close();
    onAfterMemberSelect?.();
    input.focus();
    try {
      input.setSelectionRange(nextCursor, nextCursor);
    } catch {}
  };

  const render = () => {
    if (!popover) return;
    const mm = state.mentionMenu;
    if (!mm.open || mm.chatId !== scopeKey || !mm.items.length) {
      popover.classList.add("hidden");
      popover.innerHTML = "";
      return;
    }

    const attachedChatIds = new Set(
      getDraftAttachments(draftKey)
        .filter((a) => a && a.kind === "chat_ref" && a.chatId)
        .map((a) => a.chatId),
    );
    const attachedFilePaths = new Set(
      getDraftAttachments(draftKey)
        .filter((a) => a && (a.kind === "file" || a.kind === "folder") && (a.path || a.relPath))
        .flatMap((a) => [a.path, a.relPath].filter(Boolean)),
    );
    const hasMembers = mm.items.some((it) => it.kind === "member");
    const hasFiles = mm.items.some((it) => it.kind === "file");
    const hasChats = mm.items.some((it) => it.kind === "chat_ref");
    const sectionCount = (hasMembers ? 1 : 0) + (hasFiles ? 1 : 0) + (hasChats ? 1 : 0);
    const headTitle =
      sectionCount > 1
        ? "选择 @ 成员、工作区文件或引用对话"
        : hasMembers
          ? "选择要 @ 的群内角色"
          : hasFiles
            ? "选择要引用的工作区文件 / 目录"
            : "引用其他协作对话（含已归档）";

    const listParts = [];
    let renderedMemberSection = false;
    let renderedFileSection = false;
    let renderedChatSection = false;

    mm.items.forEach((item, idx) => {
      const activeCls = idx === mm.activeIndex ? " active" : "";
      if (item.kind === "member") {
        if (!renderedMemberSection && sectionCount > 1) {
          renderedMemberSection = true;
          listParts.push('<div class="gc-mention-section-head"><span>群内角色</span></div>');
        }
        const m = item.member;
        const allMembers = getMembers() || [];
        const instIdx = getMemberInstanceBadge(m, allMembers);
        const qCount = m.runtime?.pendingCount || 0;
        const sub =
          m.role === "mr_review" && m.engine === "mr_gateway" && m.mr
            ? `${m.mr.repoName} !${m.mr.mrId} · 转发至评审群`
            : m.role === "mr_review" && m.peerMr?.mrId
              ? `${m.peerMr.repoName || ""} !${m.peerMr.mrId} · 他人 MR 评审`
              : m.runtime?.busy
                ? m.runtime.lastActivity || m.currentTask || "处理中..."
                : m.currentTask ||
                  (Array.isArray(m.ownedPaths) && m.ownedPaths.length ? `负责: ${m.ownedPaths.slice(0, 2).join(", ")}` : "") ||
                  (m.effectiveModel || m.model || normalizeCliProviderId(m.provider || "agy") !== "agy"
                    ? formatProviderModelDisplay(m.provider || "agy", m.effectiveModel || m.model || "")
                    : "") ||
                  "待命";
        listParts.push(`
          <button type="button" class="gc-mention-option${activeCls}" data-mention-idx="${idx}" role="option" aria-selected="${idx === mm.activeIndex ? "true" : "false"}">
            ${renderRoleAvatar(m.role, { size: "xs", label: m.label, busy: Boolean(m.runtime?.busy), status: m.status, instanceBadge: instIdx })}
            <div class="gc-mention-opt-text">
              <div class="gc-mention-opt-top">
                <span class="gc-mention-opt-name">${esc(m.label)}</span>
                <span class="gc-role-badge gc-role-${esc(m.role)}">${esc(m.roleTag || m.role)}</span>
                ${renderSpecialtyPillHtml(m.specialty, { compact: true })}
                ${m.runtime?.busy ? '<span class="gc-mention-state-tag is-busy">运行中</span>' : m.status === "interrupted" ? '<span class="gc-mention-state-tag is-interrupted">断点中断</span>' : qCount > 0 ? `<span class="gc-mention-state-tag is-queued">排${qCount}</span>` : ""}
              </div>
              <div class="gc-mention-opt-sub">${esc(sub)}</div>
            </div>
          </button>`);
        return;
      }

      if (item.kind === "file") {
        if (!renderedFileSection) {
          renderedFileSection = true;
          listParts.push('<div class="gc-mention-section-head"><span>工作区文件与目录</span></div>');
        }
        const fe = item.entry;
        const isAttached = attachedFilePaths.has(fe.path) || attachedFilePaths.has(fe.relPath);
        if (typeof window.WorkbenchFileMentionPicker?.renderItemHtml === "function") {
          listParts.push(
            window.WorkbenchFileMentionPicker.renderItemHtml(fe, {
              query: mm.query || "",
              active: idx === mm.activeIndex,
              attached: isAttached,
              idx,
            }),
          );
        } else {
          listParts.push(`
            <button type="button" class="gc-mention-option${activeCls}" data-mention-idx="${idx}" role="option" aria-selected="${idx === mm.activeIndex ? "true" : "false"}">
              <span class="gc-mention-opt-name">${esc(fe.relPath || fe.name || fe.path)}</span>
            </button>`);
        }
        return;
      }

      if (!renderedChatSection) {
        renderedChatSection = true;
        listParts.push('<div class="gc-mention-section-head"><span>引用其他对话（含已归档）</span></div>');
      }
      const ref = item.ref;
      const isArchived = Boolean(item.archived || ref?.status === "archived");
      const isAttached = attachedChatIds.has(item.chatId);
      const ago = ref?.updatedAt ? fmtShortAgo(ref.updatedAt) : "";
      const metaSub =
        item.snippetText ||
        [
          ref?.memberCount > 0 ? `${ref.memberCount} 角色` : "",
          ref?.messageCount > 0 ? `${ref.messageCount} 条消息` : "",
          ago,
          ref?.previewSnippet || "",
        ]
          .filter(Boolean)
          .join(" · ") ||
        "协作对话";
      listParts.push(`
        <button type="button" class="gc-mention-option gc-mention-option-chatref${activeCls}${isArchived ? " is-archived" : ""}${isAttached ? " is-selected" : ""}" data-mention-idx="${idx}" role="option" aria-selected="${idx === mm.activeIndex ? "true" : "false"}">
          <span class="gc-mention-chatref-icon" aria-hidden="true">${SVG.refChat}</span>
          <div class="gc-mention-opt-text">
            <div class="gc-mention-opt-top">
              <span class="gc-mention-opt-name">${esc(ref?.title || item.chatId)}</span>
              <span class="gc-mention-chatref-badge${isArchived ? " is-archived" : ""}">${isArchived ? "已归档" : "活跃"}</span>
              ${isAttached ? '<span class="gc-mention-chatref-selected">已引用</span>' : ""}
            </div>
            <div class="gc-mention-opt-sub">${esc(metaSub)}</div>
          </div>
        </button>`);
    });

    popover.classList.remove("hidden");
    popover.innerHTML = `
      <div class="gc-mention-head">${headTitle} <span class="muted">↑↓ 切换 · Enter 选中</span></div>
      <div class="gc-mention-list">${listParts.join("")}</div>`;

    popover.querySelectorAll("[data-mention-idx]").forEach((opt) => {
      opt.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        const idx = Number(opt.getAttribute("data-mention-idx"));
        if (mm.items[idx]) selectItem(mm.items[idx]);
      });
    });

    const activeEl = popover.querySelector(".gc-mention-option.active");
    activeEl?.scrollIntoView?.({ block: "nearest" });
  };

  const itemKey = (it) =>
    it?.kind === "chat_ref"
      ? `chat:${it.chatId}`
      : it?.kind === "file"
        ? `file:${it.entry?.path || it.entry?.relPath || ""}`
        : `mem:${it?.member?.id || ""}`;

  const syncFromInput = () => {
    if (!input) return;
    const chat = getChat();
    const effectiveCwd = String(getCwd() || chat?.defaultCwd || "").trim();
    const cursor = input.selectionStart ?? input.value.length;
    const trig = detectChatMentionTrigger(chat, input.value, cursor);
    if (!trig) {
      if (state.mentionMenu.open && state.mentionMenu.chatId === scopeKey) close();
      else cancelRemote();
      return;
    }

    const prefixMatch = trig.query.match(/^(?:对话|chat|引用)[:：]\s*(.*)$/i);
    const filePrefixMatch = trig.query.match(/^(?:文件|file|path)[:：]\s*(.*)$/i);
    const onlyChats = Boolean(prefixMatch);
    const onlyFiles = Boolean(filePrefixMatch);
    const chatQuery = (onlyChats ? prefixMatch[1] : onlyFiles ? "" : trig.query).trim();
    const fileQuery = (onlyFiles ? filePrefixMatch[1] : onlyChats ? "" : trig.query).trim();
    const memberQuery = onlyChats || onlyFiles ? "" : trig.query.trim().toLowerCase();

    const membersList = onlyChats || onlyFiles ? [] : sortMembersForDisplay(getMembers() || []);
    const memberItems = membersList
      .filter((m) => {
        if (!memberQuery) return true;
        return `${m.label} ${m.specialty || ""} ${m.currentTask || ""} ${(m.ownedPaths || []).join(" ")} ${m.roleTag || ""} ${m.role} ${m.mr?.mrId || ""}`
          .toLowerCase()
          .includes(memberQuery);
      })
      .map((member) => ({ kind: "member", member }));

    const localChatItems = onlyFiles ? [] : filterLocalChatsForMention(chatQuery, excludeChatId, 6);
    const combined = [...memberItems, ...localChatItems];
    let latestFileItems = [];
    let latestChatItems = localChatItems;

    cancelRemote();

    const applyCombined = (itemsList) => {
      if (!itemsList.length) {
        if (state.mentionMenu.chatId === scopeKey) {
          state.mentionMenu = { open: false, chatId: "", query: "", startIndex: -1, activeIndex: 0, items: [] };
        }
        if (popover) {
          popover.classList.add("hidden");
          popover.innerHTML = "";
        }
        return;
      }
      const prevActiveKey =
        state.mentionMenu.open && state.mentionMenu.chatId === scopeKey
          ? itemKey(state.mentionMenu.items[state.mentionMenu.activeIndex])
          : "";
      let nextIdx = 0;
      if (prevActiveKey) {
        const found = itemsList.findIndex((it) => itemKey(it) === prevActiveKey);
        if (found >= 0) nextIdx = found;
      }
      state.mentionMenu = {
        open: true,
        chatId: scopeKey,
        query: trig.query,
        startIndex: trig.startIndex,
        activeIndex: nextIdx,
        items: itemsList,
      };
      render();
    };

    applyCombined(combined);

    const seq = ++remoteSeq;
    const canSearchFiles = Boolean(
      !onlyChats &&
        window.WorkbenchFileMentionPicker?.searchFiles &&
        (chat?.id || effectiveCwd),
    );

    if (canSearchFiles) {
      void window.WorkbenchFileMentionPicker.searchFiles({
        chatId: chat?.id || "",
        cwd: effectiveCwd,
        query: fileQuery,
        api,
        limit: 6,
        scopeKey,
      }).then((res) => {
        if (!res || res.cancelled || !input.isConnected || seq !== remoteSeq) return;
        const liveCursor = input.selectionStart ?? input.value.length;
        const liveTrig = detectChatMentionTrigger(getChat(), input.value, liveCursor);
        if (!liveTrig || liveTrig.startIndex !== trig.startIndex || liveTrig.query !== trig.query) return;
        const entries = Array.isArray(res.items) ? res.items : [];
        latestFileItems = entries.map((fe) => ({ kind: "file", entry: fe }));
        applyCombined([...memberItems, ...latestFileItems, ...latestChatItems]);
      });
    }

    if (chatQuery && !onlyFiles) {
      remoteTimer = setTimeout(async () => {
        remoteTimer = null;
        if (!input.isConnected || seq !== remoteSeq) return;
        const params = new URLSearchParams({
          q: chatQuery,
          kind: "collab",
          includeArchived: "true",
          limit: "6",
          maxSnippets: "1",
        });
        try {
          const data = await api(`/api/search?${params.toString()}`);
          if (!input.isConnected || seq !== remoteSeq) return;
          const liveCursor = input.selectionStart ?? input.value.length;
          const liveTrig = detectChatMentionTrigger(getChat(), input.value, liveCursor);
          if (!liveTrig || liveTrig.startIndex !== trig.startIndex || liveTrig.query !== trig.query) return;

          latestChatItems = mergeRemoteChatsForMention(data?.results, localChatItems, excludeChatId, 6);
          applyCombined([...memberItems, ...latestFileItems, ...latestChatItems]);
        } catch {}
      }, 160);
    }
  };

  const handleKeydown = (ev) => {
    if (state.mentionMenu.open && state.mentionMenu.chatId === scopeKey && state.mentionMenu.items.length > 0) {
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        state.mentionMenu.activeIndex = (state.mentionMenu.activeIndex + 1) % state.mentionMenu.items.length;
        render();
        return true;
      }
      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        state.mentionMenu.activeIndex =
          (state.mentionMenu.activeIndex - 1 + state.mentionMenu.items.length) % state.mentionMenu.items.length;
        render();
        return true;
      }
      if (ev.key === "Enter" || ev.key === "Tab") {
        ev.preventDefault();
        selectItem(state.mentionMenu.items[state.mentionMenu.activeIndex]);
        return true;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        close();
        return true;
      }
    }
    return false;
  };

  return { close, render, syncFromInput, selectItem, handleKeydown };
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

async function uploadBrowserFile(file) {
  if (file.size > 15 * 1024 * 1024) {
    throw new Error(`文件过大（超过 15 MB）：${file.name}`);
  }
  const dataUrl = await readFileAsDataUrl(file);
  const res = await api("/api/attachments", {
    method: "POST",
    body: JSON.stringify({
      name: file.name || `image-${Date.now()}.png`,
      mimeType: file.type || "",
      dataBase64: dataUrl,
    }),
  });
  return res.attachment;
}

async function uploadLargeTextAttachment(text) {
  const lines = text.split(/\r?\n/).length;
  const res = await api("/api/attachments", {
    method: "POST",
    body: JSON.stringify({
      name: `pasted-${lines}lines.txt`,
      mimeType: "text/plain; charset=utf-8",
      textContent: text,
    }),
  });
  return { ...res.attachment, localText: text };
}

async function uploadLocalPathAttachment(localPath) {
  const res = await api("/api/attachments", {
    method: "POST",
    body: JSON.stringify({ localPath }),
  });
  return res.attachment;
}

function getSlashCommandsForPane(paneKind) {
  let base = [];
  if (paneKind === "new") {
    base = [
      { cmd: "/ref", title: "引用其他协作对话", desc: "附加其他对话（含已归档）上下文供主管理或成员参考", immediate: true },
      { cmd: "/plan", title: "切换为 Plan 规划模式", desc: "先调研制定方案，暂不直接修改代码 (Shift+Tab)", immediate: true },
      { cmd: "/auto", title: "切换回 Auto 全自动模式", desc: "恢复自主执行与代码修改能力", immediate: true },
      { cmd: "/dev", title: "切换预拉「研发」角色", desc: "创建对话时预先拉入研发成员协同改代码与提 MR", immediate: true },
      { cmd: "/qa", title: "切换预拉「测试」角色", desc: "创建对话时预先拉入测试成员协同回归与审查", immediate: true },
    ];
  } else if (paneKind === "chat") {
    base = [
      { cmd: "/ref", title: "引用其他协作对话", desc: "附加其他对话（含已归档）上下文供主管理或成员参考", immediate: true },
      { cmd: "/plan", title: "切换为 Plan 规划模式", desc: "先调研制定方案，暂不直接修改代码 (Shift+Tab)", immediate: true },
      { cmd: "/auto", title: "切换回 Auto 全自动模式", desc: "恢复自主执行与代码修改能力", immediate: true },
      { cmd: "/invite", title: "按需拉角色入群", desc: "拉入研发、测试、MR 评审或自定义角色", immediate: true },
      { cmd: "/terminal", title: "打开内置终端", desc: "在右侧工作台打开交互式 PTY 终端 Tab", immediate: true },
      { cmd: "/compact", title: "压缩当前上下文", desc: "提炼关键决策与已改文件，释放上下文窗口水位", immediate: true },
      { cmd: "/rewind", title: "回滚历史快照", desc: "查看并无侵入回滚工作区文件到指定轮次快照", immediate: true },
      { cmd: "/fork", title: "分叉新对话", desc: "从当前最新消息分叉独立协作对话继续探索", immediate: true },
      { cmd: "/export", title: "导出复盘报告", desc: "一键下载本协作对话的 Markdown 复盘报告", immediate: true },
      { cmd: "/permissions", title: "切换权限模式", desc: "在 只读 / 安全自动 / 全自动 间切换（可加参数如 /permissions readonly）", immediate: true },
      { cmd: "/review", title: "打开代码 Diff 审查", desc: "在右侧工作台查看工作区变更与目标分支 Diff", immediate: true },
      { cmd: "/files", title: "打开工作区文件树", desc: "浏览并预览当前对话工作区目录与文件", immediate: true },
      { cmd: "/browser", title: "打开内置浏览器", desc: "浏览网页、本地预览服务并点选页面元素", immediate: true },
      { cmd: "/resources", title: "打开本次对话资源", desc: "查看文档、测试结果、本地服务与截图佐证", immediate: true },
      { cmd: "/members", title: "展开 / 收起群成员面板", desc: "管理各角色模型、工作目录及 MR 卡点操作", immediate: true },
      { cmd: "/channel", title: "发送结果到外部通道会话", desc: "将本群结论以纯文本发往关联或指定外部通道会话", immediate: true },
      { cmd: "/abort", title: "中止群内忙碌成员", desc: "停止当前群内正在运行的 AI 角色", immediate: true },
      { cmd: "/distill", title: "从本对话提炼长期经验", desc: "提取可复用工作流、避坑教训与偏好存入长期记忆库", immediate: true },
      { cmd: "/archive", title: "归档当前协作对话", desc: "归档并释放后台进程与托管 worktree", immediate: true },
    ];
  }
  if (base.length && Array.isArray(state.extensionTemplates) && state.extensionTemplates.length > 0) {
    const existingCmds = new Set(base.map((c) => c.cmd.trim().toLowerCase()));
    for (const tpl of state.extensionTemplates) {
      if (!tpl) continue;
      const rawCmd = String(tpl.cmd || tpl.command || "").trim();
      if (!rawCmd) continue;
      const normCmd = rawCmd.startsWith("/") ? rawCmd : `/${rawCmd}`;
      if (existingCmds.has(normCmd.toLowerCase())) continue;
      existingCmds.add(normCmd.toLowerCase());
      base.push({
        cmd: normCmd,
        title: String(tpl.title || tpl.name || normCmd),
        desc: String(tpl.desc || tpl.description || "自定义 Prompt 模板"),
        prompt: String(tpl.prompt || tpl.content || ""),
        isTemplate: true,
        immediate: false,
      });
    }
  }
  return base;
}

function renderComposerAttachmentStripHtml(attachments) {
  const list = Array.isArray(attachments) ? attachments : [];
  if (!list.length) return "";
  return list
    .map((a, idx) => {
      if (a.kind === "chat_ref") {
        if (window.WorkbenchChatRefPicker?.renderComposerChipHtml) {
          return window.WorkbenchChatRefPicker.renderComposerChipHtml(a, idx, esc);
        }
        return `
        <div class="t3-att-chip t3-att-chat-ref${a.status === "archived" ? " is-archived" : ""}" data-att-idx="${idx}" data-chat-ref-id="${esc(a.chatId || "")}">
          <span class="t3-att-icon t3-att-chat-ref-icon" aria-hidden="true">${SVG.refChat}</span>
          <div class="t3-att-info">
            <span class="t3-att-name">${esc(a.title || a.name || a.chatId || "引用对话")}</span>
            <span class="t3-att-meta">${a.status === "archived" ? "引用对话 · 已归档" : "引用对话"}</span>
          </div>
          <button type="button" class="t3-att-remove" data-remove-att="${idx}" title="移除对话引用" aria-label="移除">${SVG.close}</button>
        </div>`;
      }
      if (a.kind === "element") {
        const el = a.element || a;
        const tag = el.tagName ? `<${el.tagName}>` : "元素";
        const sel = el.selector || a.name || "";
        const note = el.userNote || el.textSnippet || el.pageUrl || "";
        const shotUrl = a.screenshotUrl || a.url || "";
        const thumbHtml = shotUrl
          ? `<button type="button" class="t3-att-thumb-btn" data-preview-img="${esc(shotUrl)}" data-preview-name="${esc(a.name || sel)}" title="点击放大预览元素截图"><img src="${esc(shotUrl)}" alt="${esc(sel)}" /></button>`
          : `<span class="t3-att-icon">${window.AgentWorkbench?.SVG?.inspect || SVG.compass}</span>`;
        return `
        <div class="t3-att-chip t3-att-element" data-att-idx="${idx}" title="${esc(`${sel}\n${el.pageUrl || ""}\n${el.userNote || ""}`)}">
          ${thumbHtml}
          <div class="t3-att-info">
            <span class="t3-att-element-tag truncate">${esc(`${tag} ${sel}`)}</span>
            <span class="t3-att-element-note">${esc(note || "页面元素引用")}</span>
          </div>
          <button type="button" class="t3-att-remove" data-remove-att="${idx}" title="移除元素引用" aria-label="移除">${SVG.close}</button>
        </div>`;
      }
      if (a.kind === "image" && a.url) {
        return `
        <div class="t3-att-chip t3-att-img" data-att-idx="${idx}">
          <button type="button" class="t3-att-thumb-btn" data-preview-img="${esc(a.url)}" data-preview-name="${esc(a.name)}" title="点击放大预览">
            <img src="${esc(a.url)}" alt="${esc(a.name)}" />
          </button>
          <div class="t3-att-info">
            <span class="t3-att-name" title="${esc(a.name)}">${esc(a.name)}</span>
            <span class="t3-att-meta">${esc(fmtBytes(a.size) || "图片")}</span>
          </div>
          <button type="button" class="t3-att-remove" data-remove-att="${idx}" title="移除附件" aria-label="移除">${SVG.close}</button>
        </div>`;
      }
      const icon = a.kind === "folder" ? SVG.folder : a.kind === "text" ? SVG.fileText : SVG.file;
      const meta = [a.lines ? `${a.lines} 行` : "", a.size ? fmtBytes(a.size) : a.kind === "folder" ? "目录" : ""]
        .filter(Boolean)
        .join(" · ");
      const inlineBtn =
        a.kind === "text" && a.localText
          ? `<button type="button" class="t3-att-inline" data-inline-att="${idx}" title="展开回输入框正文">展开</button>`
          : "";
      return `
      <div class="t3-att-chip" data-att-idx="${idx}">
        <span class="t3-att-icon">${icon}</span>
        <div class="t3-att-info">
          <span class="t3-att-name" title="${esc(a.path || a.name)}">${esc(a.name)}</span>
          <span class="t3-att-meta">${esc(meta || a.path || "文件")}</span>
        </div>
        ${inlineBtn}
        <button type="button" class="t3-att-remove" data-remove-att="${idx}" title="移除附件" aria-label="移除">${SVG.close}</button>
      </div>`;
    })
    .join("");
}

function buildComposerModelTriggerMeta({
  provider = "agy",
  model = "",
  effort = "",
  mode = "auto",
  targetMemberLabel = "",
} = {}) {
  const cliProvider = normalizeCliProviderId(provider);
  const modelInfo = describeActiveModel(model, effort, cliProvider);
  const effLabel = EFFORT_LABELS[modelInfo.effort] || "";
  const modeInfo = MODE_META[mode] || MODE_META.auto;
  const isPlan = mode === "plan";
  const isEdits = mode === "accept-edits";
  const unifiedModelLabel = effLabel ? `${modelInfo.baseLabel} · ${effLabel}` : modelInfo.baseLabel;
  const providerPrefix = cliProvider !== "agy" ? getCliProviderShortName(cliProvider) : "";
  const buttonInnerHtml = `${
    providerPrefix
      ? `<span class="t3-model-provider-prefix">${esc(providerPrefix)}</span><span class="t3-model-provider-sep" aria-hidden="true">·</span>`
      : ""
  }<span class="t3-pill-label">${esc(unifiedModelLabel)}</span>${SVG.chevronDown}`;
  const titleParts = [];
  if (targetMemberLabel) titleParts.push(`目标成员 @${targetMemberLabel}`);
  titleParts.push(`模型与执行配置 (⌘⇧M / ⇧Tab)：${getCliProviderDisplayName(cliProvider)} · ${modelInfo.id || "默认模型"}${effLabel ? ` (${effLabel})` : ""} · ${modeInfo.label}`);
  const modeBadgeHtml = isPlan
    ? `<button type="button" class="t3-mode-badge is-plan" data-t3-mode-badge title="${esc(modeInfo.desc)} (Shift+Tab 切回 Auto)">${SVG.compass}<span>Plan</span></button>`
    : isEdits
      ? `<button type="button" class="t3-mode-badge is-edits" data-t3-mode-badge title="${esc(modeInfo.desc)}">${SVG.bolt}<span>Accept Edits</span></button>`
      : "";
  return {
    cliProvider,
    modelInfo,
    effLabel,
    modeInfo,
    isPlan,
    isEdits,
    unifiedModelLabel,
    providerPrefix,
    buttonInnerHtml,
    title: titleParts.join(" · "),
    modeBadgeHtml,
  };
}

function renderT3ComposerHtml({
  draftKey,
  containerClass = "",
  placeholder = "",
  provider = "agy",
  model = "",
  effort = "",
  mode = "auto",
  targetMemberLabel = "",
  cwd = "",
  branch = "",
  cwdEditable = false,
  cwdExtraCount = 0,
  busy = false,
  allowStop = false,
  stopBtnTitle = "中止当前运行",
  showModelControls = true,
  allowAttachments = true,
  showMentionPopover = false,
  showAtButton = false,
  showRefChatButton = false,
  showAttachedBar = false,
  permissionDockHostHtml = "",
  askQuestionHostHtml = "",
  replyBarHtml = "",
  targetHintBarHtml = "",
  subfooterLeftHtml = "",
  subfooterRightHint = "",
  sendBtnTitle = "发送 (Enter)",
  sendBtnAttr = "data-t3-send",
}) {
  const triggerMeta = buildComposerModelTriggerMeta({
    provider,
    model,
    effort,
    mode,
    targetMemberLabel,
  });
  const isPlan = triggerMeta.isPlan;
  const isExpanded = state.composerExpanded.has(draftKey);
  const attachments = getDraftAttachments(draftKey);

  const modelControlsHtml = showModelControls
    ? `
      <span class="t3-sep" aria-hidden="true"></span>
      <button type="button" class="t3-pill t3-model-pill" data-t3-model-btn title="${esc(triggerMeta.title)}">
        ${triggerMeta.buttonInnerHtml}
      </button>
      <span class="t3-mode-badge-slot" data-t3-mode-badge-slot>${triggerMeta.modeBadgeHtml}</span>`
    : "";

  const cwdExtraHtml = cwdExtraCount > 0 ? `<span class="t3-cwd-extra-badge" title="当前工作区共 ${cwdExtraCount + 1} 个目录">+${cwdExtraCount}</span>` : "";
  const ctxPillHtml = branch
    ? `<span class="t3-sub-item mono" title="分支: ${esc(branch)}&#10;目录: ${esc(cwd || "")}">${SVG.branch}<span>${esc(branch)}</span></span>`
    : cwdEditable
      ? `<button type="button" class="t3-sub-btn" data-t3-cwd-btn title="${cwd ? `点击切换工作目录：${esc(cwd)}` : "点击选择工作目录"}">${SVG.folder}<span>${esc(cwd ? shortDirLabel(cwd) : "选择工作目录")}</span>${cwdExtraHtml}</button>`
      : cwd
        ? `<span class="t3-sub-item" title="工作目录: ${esc(cwd)}">${SVG.folder}<span>${esc(shortDirLabel(cwd))}</span>${cwdExtraHtml}</span>`
        : "";

  const hasSubfooter = Boolean(subfooterLeftHtml || ctxPillHtml || subfooterRightHint);
  const plusHintParts = [];
  if (allowAttachments) plusHintParts.push("添加附件");
  if (showAtButton) plusHintParts.push("@ 成员");
  if (showRefChatButton) plusHintParts.push("引用对话");
  plusHintParts.push("/ 快捷命令");
  const hasVisibleTopBar = Boolean(replyBarHtml) || (Boolean(targetHintBarHtml) && !targetHintBarHtml.includes("gc-target-bar hidden"));

  return `
    <div class="composer-dock t3-dock">
      <div class="composer-container t3-composer-container ${containerClass}">
        ${showMentionPopover ? '<div class="gc-mention-popover hidden" data-mention-popover role="listbox" aria-label="选择群成员或引用其他对话"></div>' : ""}
        <div class="t3-slash-popover hidden" data-slash-popover role="listbox" aria-label="快捷斜杠命令"></div>
        <div class="t3-popover hidden" data-t3-popover></div>
        <div class="gc-queue-popover hidden" data-queue-popover role="dialog" aria-label="排队消息管理"></div>
        ${permissionDockHostHtml}
        ${askQuestionHostHtml}
        ${showAttachedBar ? '<div class="composer-attached-bar hidden" data-attached-bar></div>' : ""}
        ${replyBarHtml}
        ${targetHintBarHtml}
        <div class="composer-box t3-composer-box ${hasVisibleTopBar ? "has-reply-bar" : ""} ${isExpanded ? "is-expanded" : ""} ${isPlan ? "is-plan-mode" : ""}" data-t3-box>
          ${allowAttachments ? '<div class="t3-drop-overlay" data-t3-drop-overlay><span>松开鼠标以添加图片 / 文件附件</span></div>' : ""}
          <div class="t3-attach-strip ${attachments.length ? "" : "hidden"}" data-t3-attach-strip>${renderComposerAttachmentStripHtml(attachments)}</div>
          <div class="voice-refine-host hidden" data-t3-voice-refine-host></div>
          <div class="t3-textarea-wrap ${isExpanded ? "has-expand-btn" : ""}" data-t3-textarea-wrap>
            <textarea class="composer-textarea" rows="2" data-composer-input data-draft-key="${esc(draftKey)}" placeholder="${esc(placeholder)}"></textarea>
            <button type="button" class="t3-expand-btn ${isExpanded ? "" : "hidden"}" data-t3-expand-btn title="${isExpanded ? "收起输入框" : "展开多行编辑"}" aria-label="展开或收起输入框">
              ${isExpanded ? SVG.shrink : SVG.expand}
            </button>
          </div>
          ${allowAttachments ? '<input type="file" multiple class="hidden" data-t3-file-input />' : ""}
          <div class="composer-bar t3-composer-bar">
            <div class="t3-bar-left">
              <button type="button" class="t3-icon-chip t3-plus-btn" data-t3-plus-btn title="${esc(plusHintParts.join(" · "))}" aria-label="插入内容" aria-haspopup="menu" aria-expanded="false">${SVG.plus}</button>
              ${modelControlsHtml}
            </div>
            <div class="t3-bar-right">
              <span class="t3-char-meta hidden" data-t3-char-meta></span>
              <button type="button" class="t3-icon-chip t3-voice-refine-btn hidden" data-t3-voice-refine-btn title="结合上下文优化当前草稿" aria-label="结合上下文优化当前草稿">${SVG.sparkles}</button>
              <button type="button" class="t3-icon-chip t3-voice-btn" data-t3-voice-btn title="语音听写 (Alt+Shift+V)" aria-label="语音听写">${SVG.mic}</button>
              ${
                allowStop || busy
                  ? `<button type="button" class="t3-inline-stop ${busy ? "" : "hidden"}" data-t3-inline-stop title="${esc(stopBtnTitle)}" aria-label="中止运行">${SVG.stop}</button>`
                  : ""
              }
              <button type="button" class="send-circle-btn" ${sendBtnAttr} title="${esc(sendBtnTitle)}" aria-label="发送">${SVG.send}</button>
            </div>
          </div>
        </div>
        ${
          hasSubfooter
            ? `<div class="t3-subfooter">
                 <div class="t3-subfooter-left">
                   ${subfooterLeftHtml}
                   ${ctxPillHtml}
                 </div>
                 ${subfooterRightHint ? `<div class="t3-subfooter-right">${esc(subfooterRightHint)}</div>` : ""}
               </div>`
            : ""
        }
      </div>
    </div>`;
}

function syncComposerSendStateForDraft(draftKey) {
  const key = String(draftKey || "").trim();
  if (!key || typeof document === "undefined") return;
  const hasAtt = getDraftAttachments(key).length > 0;
  const hasComments = Boolean(window.WorkbenchSelectionComment?.hasDraftComments?.(key));
  document.querySelectorAll("[data-composer-input]").forEach((inp) => {
    if (inp.getAttribute("data-draft-key") !== key) return;
    const box = inp.closest?.("[data-t3-box]");
    const sendBtn = box?.querySelector?.(".send-circle-btn");
    if (!sendBtn) return;
    if (sendBtn.dataset?.sending === "1" || (key === "new-chat" && state.newChat.submitting)) {
      sendBtn.disabled = true;
      return;
    }
    const hasText = Boolean(String(inp.value || "").trim());
    sendBtn.disabled = !(hasText || hasAtt || hasComments);
  });
}

function bindT3Composer(
  container,
  {
    draftKey,
    paneKind,
    chatId = "",
    provider = "agy",
    model = "",
    effort = "",
    mode = "auto",
    targetMemberLabel = "",
    cwd = "",
    activeWorkspace = null,
    allowAttachments = true,
    showAtOption = false,
    showRefChatOption = false,
    enterToSend = true,
    onSend,
    onAbort = null,
    onUpdateSettings = null,
    onSlashCommand = null,
    onInsertAt = null,
    onOpenRefChatPicker = null,
    onInputChange = null,
    onBeforeKeydown = null,
  },
) {
  const box = container.querySelector("[data-t3-box]");
  const input = container.querySelector("[data-composer-input]");
  const textareaWrap = container.querySelector("[data-t3-textarea-wrap]");
  const expandBtn = container.querySelector("[data-t3-expand-btn]");
  const plusBtn = container.querySelector("[data-t3-plus-btn]");
  const wsCwdBtn = container.querySelector("[data-t3-ws-cwd-btn]");
  const attachStrip = container.querySelector("[data-t3-attach-strip]");
  const fileInput = container.querySelector("[data-t3-file-input]");
  const t3Popover = container.querySelector("[data-t3-popover]");
  const slashPopover = container.querySelector("[data-slash-popover]");
  const charMeta = container.querySelector("[data-t3-char-meta]");
  const sendBtn = box?.querySelector?.(".send-circle-btn") || container.querySelector(".send-circle-btn");
  if (!box || !input) {
    return {
      closePopovers: () => {},
      refreshAttachments: () => {},
      syncExpandBtnVisibility: () => {},
      syncSendState: () => {},
      syncModelSettings: () => {},
    };
  }

  let curProvider = normalizeCliProviderId(provider);
  let curModel = String(model || "").trim();
  let curEffort = String(effort || "").trim().toLowerCase();
  let curMode = MODE_META[mode] ? mode : "auto";
  let curTargetLabel = String(targetMemberLabel || "").trim();

  let openPopoverKind = "";
  let voiceCtrl = null;

  const syncT3SendState = () => {
    voiceCtrl?._syncUi?.();
    if (!sendBtn) return;
    if (sendBtn.dataset?.sending === "1" || (paneKind === "new" && state.newChat.submitting)) {
      sendBtn.disabled = true;
      return;
    }
    const hasText = Boolean(String(input.value || "").trim());
    const hasAtt = allowAttachments && getDraftAttachments(draftKey).length > 0;
    const hasComments = Boolean(window.WorkbenchSelectionComment?.hasDraftComments?.(draftKey));
    sendBtn.disabled = !(hasText || hasAtt || hasComments);
  };

  const isPopoverOpen = (kind = "") =>
    Boolean(
      openPopoverKind &&
        (!kind || openPopoverKind === kind) &&
        t3Popover &&
        !t3Popover.classList.contains("hidden"),
    );

  let modelPopoverResizeHandler = null;

  const resetModelPopoverLayout = () => {
    if (
      modelPopoverResizeHandler &&
      typeof window !== "undefined" &&
      typeof window.removeEventListener === "function"
    ) {
      window.removeEventListener("resize", modelPopoverResizeHandler);
      modelPopoverResizeHandler = null;
    }
    if (wsCwdBtn) {
      wsCwdBtn.classList.remove("is-open");
      wsCwdBtn.setAttribute("aria-expanded", "false");
    }
    if (t3Popover) {
      t3Popover.classList.remove("is-model-popover", "is-ws-picker-popover", "is-flip-up", "is-flip-down");
      if (t3Popover.style) t3Popover.style.maxHeight = "";
    }
  };

  const resolvePopoverClipBounds = (anchorEl) => {
    const vh =
      (typeof window !== "undefined" && Number(window.innerHeight)) ||
      (typeof document !== "undefined" && Number(document.documentElement?.clientHeight)) ||
      0;
    let top = 0;
    let bottom = vh;
    if (!anchorEl || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
      return { top, bottom, vh };
    }
    let cur = anchorEl.parentElement;
    while (cur && cur !== document.body && cur !== document.documentElement) {
      const st = window.getComputedStyle(cur);
      const oy = st?.overflowY || st?.overflow || "";
      if (oy === "hidden" || oy === "auto" || oy === "scroll" || oy === "clip") {
        const r = cur.getBoundingClientRect?.();
        if (r && r.height > 0) {
          top = Math.max(top, r.top);
          bottom = Math.min(bottom, r.bottom);
        }
      }
      cur = cur.parentElement;
    }
    return { top, bottom, vh };
  };

  const fitModelPopoverToViewport = ({ allowFlip = true } = {}) => {
    if ((openPopoverKind !== "model" && openPopoverKind !== "ws-cwd") || !t3Popover || t3Popover.classList.contains("hidden")) return;
    const anchorEl = t3Popover.offsetParent || t3Popover.parentElement || box;
    const rect = anchorEl?.getBoundingClientRect?.();
    const { top: clipTop, bottom: clipBottom, vh } = resolvePopoverClipBounds(anchorEl);
    if (!rect || !vh || (rect.width === 0 && rect.height === 0)) return;

    const gap = 8;
    const edgePad = 14;
    const spaceAbove = Math.max(0, rect.top - clipTop - gap - edgePad);
    const spaceBelow = Math.max(0, clipBottom - rect.bottom - gap - edgePad);
    const isDefaultDownward = Boolean(
      anchorEl?.classList?.contains?.("new-chat-composer-container") ||
        t3Popover.closest?.(".new-chat-composer-container"),
    );

    const isWsPicker = openPopoverKind === "ws-cwd";
    const wspScrollEl = isWsPicker ? t3Popover.querySelector(".t3-wsp-scroll") : null;
    if (t3Popover.style) t3Popover.style.maxHeight = "";
    if (wspScrollEl?.style) wspScrollEl.style.maxHeight = "";

    const wspChromeHeight = wspScrollEl
      ? Math.max(0, (t3Popover.offsetHeight || 0) - (wspScrollEl.offsetHeight || 0))
      : 0;
    const naturalHeight = wspScrollEl
      ? Number(wspScrollEl.scrollHeight || 0) + wspChromeHeight
      : Number(t3Popover.scrollHeight || t3Popover.offsetHeight || 0);
    const desiredHeight = naturalHeight > 0 ? Math.min(460, naturalHeight) : 340;
    const flipMinSpace = isWsPicker ? 310 : 280;

    let openDownward = isDefaultDownward;
    if (allowFlip) {
      if (isDefaultDownward) {
        const shouldFlipUp = spaceBelow < desiredHeight && spaceBelow < flipMinSpace && spaceAbove > spaceBelow + 20;
        openDownward = !shouldFlipUp;
        t3Popover.classList.toggle("is-flip-up", shouldFlipUp);
        t3Popover.classList.remove("is-flip-down");
      } else {
        const shouldFlipDown = spaceAbove < desiredHeight && spaceAbove < flipMinSpace && spaceBelow > spaceAbove + 20;
        openDownward = shouldFlipDown;
        t3Popover.classList.toggle("is-flip-down", shouldFlipDown);
        t3Popover.classList.remove("is-flip-up");
      }
    } else if (isDefaultDownward) {
      openDownward = !t3Popover.classList.contains("is-flip-up");
    } else {
      openDownward = t3Popover.classList.contains("is-flip-down");
    }

    const availSpace = openDownward ? spaceBelow : spaceAbove;
    if (t3Popover.style && availSpace > 0) {
      const clampedMaxH = Math.max(120, Math.floor(availSpace));
      t3Popover.style.maxHeight = `${clampedMaxH}px`;

      // For workspace/directory picker, snap scroll viewport height to whole-row boundaries
      // so the last visible directory entry is never sliced in half on 1280x800 or shorter viewports.
      if (wspScrollEl?.style) {
        const scrollAvail = Math.max(48, clampedMaxH - wspChromeHeight);
        const scrollTotal = Number(wspScrollEl.scrollHeight || 0);
        if (scrollTotal > scrollAvail + 1) {
          const scrollRect = wspScrollEl.getBoundingClientRect?.();
          const items = Array.from(wspScrollEl.querySelectorAll(".t3-wsp-item"));
          let snappedBottom = 0;
          for (const item of items) {
            const ir = item.getBoundingClientRect?.();
            const relBottom =
              scrollRect && ir && ir.height > 0
                ? Math.ceil(ir.bottom - scrollRect.top + (wspScrollEl.scrollTop || 0))
                : Math.ceil((item.offsetTop || 0) + (item.offsetHeight || 0));
            if (relBottom <= scrollAvail - 2) {
              snappedBottom = relBottom;
            } else {
              break;
            }
          }
          wspScrollEl.style.maxHeight =
            snappedBottom >= 28 ? `${snappedBottom + 2}px` : `${Math.max(48, Math.floor(scrollAvail))}px`;
        } else {
          wspScrollEl.style.maxHeight = "";
        }
      }
    }
  };

  const closeT3Popover = () => {
    openPopoverKind = "";
    if (plusBtn) {
      plusBtn.classList.remove("active");
      plusBtn.setAttribute("aria-expanded", "false");
    }
    if (wsCwdBtn) {
      wsCwdBtn.classList.remove("is-open");
      wsCwdBtn.setAttribute("aria-expanded", "false");
    }
    resetModelPopoverLayout();
    if (t3Popover) {
      t3Popover.classList.add("hidden");
      t3Popover.innerHTML = "";
    }
  };

  const closeSlashMenu = () => {
    if (state.slashMenu.draftKey === draftKey) {
      state.slashMenu = { open: false, draftKey: "", query: "", activeIndex: 0, items: [] };
    }
    if (slashPopover) {
      slashPopover.classList.add("hidden");
      slashPopover.innerHTML = "";
    }
  };

  const closeAllPopovers = () => {
    closeT3Popover();
    closeSlashMenu();
    if (state.openQueuePopover) closeQueuePopover();
  };

  const focusComposerInput = () => {
    const target = input.isConnected ? input : container.querySelector("[data-composer-input]");
    target?.focus();
  };

  const syncExpandBtnVisibility = () => {
    if (!expandBtn) return;
    const isExpanded = state.composerExpanded.has(draftKey);
    let show = isExpanded;
    if (!show && input.value) {
      const explicitLines = input.value.split("\n").length;
      if (explicitLines > 3) {
        show = true;
      } else {
        const cs = typeof getComputedStyle === "function" ? getComputedStyle(input) : null;
        const lh = parseFloat(cs?.lineHeight) || 20;
        const padY = (parseFloat(cs?.paddingTop) || 11) + (parseFloat(cs?.paddingBottom) || 6);
        if (input.scrollHeight - padY > lh * 3.15) {
          show = true;
        }
      }
    }
    expandBtn.classList.toggle("hidden", !show);
    textareaWrap?.classList.toggle("has-expand-btn", show);
  };

  const refreshCharMeta = () => {
    if (!charMeta) return;
    const len = input.value.length;
    const attCount = getDraftAttachments(draftKey).length;
    const parts = [];
    if (attCount > 0) parts.push(`${attCount} 附件`);
    if (len >= 300) parts.push(`${len} 字`);
    charMeta.textContent = parts.join(" · ");
    charMeta.classList.toggle("hidden", parts.length === 0);
  };

  const refreshAttachments = () => {
    if (!attachStrip) return;
    const list = getDraftAttachments(draftKey);
    attachStrip.classList.toggle("hidden", list.length === 0);
    attachStrip.innerHTML = renderComposerAttachmentStripHtml(list);
    bindImagePreviewClicks(attachStrip);
    attachStrip.querySelectorAll("[data-remove-att]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-remove-att"));
        const cur = [...getDraftAttachments(draftKey)];
        cur.splice(idx, 1);
        setDraftAttachments(draftKey, cur);
        refreshAttachments();
        refreshCharMeta();
      });
    });
    attachStrip.querySelectorAll("[data-inline-att]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const idx = Number(btn.getAttribute("data-inline-att"));
        const cur = [...getDraftAttachments(draftKey)];
        const item = cur[idx];
        if (!item?.localText) return;
        cur.splice(idx, 1);
        setDraftAttachments(draftKey, cur);
        const sep = input.value && !input.value.endsWith("\n") ? "\n" : "";
        input.value = `${input.value}${sep}${item.localText}`;
        state.drafts.set(draftKey, input.value);
        autoResizeTextarea(input);
        syncExpandBtnVisibility();
        refreshAttachments();
        refreshCharMeta();
        onInputChange?.();
        input.focus();
      });
    });
    refreshCharMeta();
    syncT3SendState();
  };

  const addAttachments = (items) => {
    const valid = (items || []).filter(Boolean);
    if (!valid.length) return;
    const cur = [...getDraftAttachments(draftKey), ...valid].slice(0, 20);
    setDraftAttachments(draftKey, cur);
    refreshAttachments();
  };

  const handleFiles = async (fileList) => {
    const files = [...(fileList || [])];
    if (!files.length) return;
    const uploaded = [];
    for (const file of files.slice(0, 12)) {
      try {
        const att = await uploadBrowserFile(file);
        uploaded.push(att);
      } catch (err) {
        showToast(err.message, true);
      }
    }
    if (uploaded.length) {
      addAttachments(uploaded);
      showToast(`已添加 ${uploaded.length} 个附件`);
    }
  };

  // Drag & Drop files/images onto composer
  if (allowAttachments) {
    let dragDepth = 0;
    box.addEventListener("dragenter", (ev) => {
      if (!ev.dataTransfer?.types?.includes("Files")) return;
      ev.preventDefault();
      dragDepth++;
      box.classList.add("is-dragover");
    });
    box.addEventListener("dragover", (ev) => {
      if (!ev.dataTransfer?.types?.includes("Files")) return;
      ev.preventDefault();
      ev.dataTransfer.dropEffect = "copy";
    });
    box.addEventListener("dragleave", () => {
      dragDepth = Math.max(0, dragDepth - 1);
      if (dragDepth === 0) box.classList.remove("is-dragover");
    });
    box.addEventListener("drop", async (ev) => {
      if (!ev.dataTransfer?.files?.length) return;
      ev.preventDefault();
      dragDepth = 0;
      box.classList.remove("is-dragover");
      await handleFiles(ev.dataTransfer.files);
      input.focus();
    });

    fileInput?.addEventListener("change", async () => {
      if (fileInput.files?.length) {
        try {
          await handleFiles(fileInput.files);
        } finally {
          fileInput.value = "";
          input.focus();
        }
      }
    });

    // Clipboard paste: images -> thumbnail attachment; huge text (>= 4000 chars or >= 120 lines) -> text attachment
    input.addEventListener("paste", async (ev) => {
      const cd = ev.clipboardData;
      if (!cd) return;
      const imageFiles = [];
      for (const item of cd.items || []) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) imageFiles.push(f);
        }
      }
      if (imageFiles.length > 0) {
        ev.preventDefault();
        await handleFiles(imageFiles);
        return;
      }
      const pastedText = cd.getData("text/plain") || "";
      const lineCount = pastedText.split(/\r?\n/).length;
      if (pastedText.length >= 4000 || lineCount >= 120) {
        ev.preventDefault();
        try {
          const att = await uploadLargeTextAttachment(pastedText);
          addAttachments([att]);
          showToast(`已将 ${lineCount} 行长文本折叠为附件（可点「展开」还原）`);
        } catch (err) {
          // Fallback: paste inline if upload fails
          const start = input.selectionStart ?? input.value.length;
          const end = input.selectionEnd ?? start;
          input.value = input.value.slice(0, start) + pastedText + input.value.slice(end);
          state.drafts.set(draftKey, input.value);
          autoResizeTextarea(input);
          syncExpandBtnVisibility();
        }
      }
    });
  }

  const openLocalPathAttachView = () => {
    openPopoverKind = "plus";
    resetModelPopoverLayout();
    t3Popover.classList.remove("hidden");
    t3Popover.innerHTML = `
      <div class="t3-pop-head">
        <button type="button" class="t3-pop-back" data-pop-back-plus>← 返回</button>
        <span>附加本地路径</span>
      </div>
      <div class="t3-pop-list">
        <div class="t3-pop-path-box" style="margin-top:0;">
          <div class="t3-pop-item-desc" style="margin-top:0;">零拷贝引用本地文件或目录路径</div>
          <div class="t3-pop-path-row">
            <input type="text" class="input mono t3-pop-input" data-pop-local-path placeholder="${esc(cwd || "/Users/...")}" />
            <button type="button" class="btn btn-primary btn-xs" data-pop-attach-path>附加</button>
          </div>
        </div>
      </div>`;

    t3Popover.querySelector("[data-pop-back-plus]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      renderPlusMenuPopover();
    });
    const pathInput = t3Popover.querySelector("[data-pop-local-path]");
    const doAttachPath = async () => {
      const p = pathInput?.value?.trim() || "";
      if (!p) return;
      try {
        const att = await uploadLocalPathAttachment(p);
        addAttachments([att]);
        closeT3Popover();
        showToast(`已附加本地${att.kind === "folder" ? "目录" : "文件"}: ${att.name}`);
        input.focus();
      } catch (err) {
        showToast(err.message, true);
      }
    };
    t3Popover.querySelector("[data-pop-attach-path]")?.addEventListener("click", doAttachPath);
    pathInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        doAttachPath();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeT3Popover();
        focusComposerInput();
      }
    });
    setTimeout(() => pathInput?.focus(), 10);
  };

  const renderPlusMenuPopover = () => {
    if (state.openQueuePopover) closeQueuePopover();
    openPopoverKind = "plus";
    if (plusBtn) {
      plusBtn.classList.add("active");
      plusBtn.setAttribute("aria-expanded", "true");
    }
    resetModelPopoverLayout();
    t3Popover.classList.remove("hidden");
    t3Popover.innerHTML = `
      <div class="t3-pop-list t3-plus-menu" role="menu">
        ${
          allowAttachments
            ? `<div class="t3-plus-attach-row">
                 <button type="button" class="t3-pop-item t3-plus-item" role="menuitem" data-pop-upload-file>
                   ${SVG.paperclip}
                   <div class="t3-pop-item-main">
                     <div class="t3-pop-item-title">添加附件</div>
                     <div class="t3-pop-item-desc">图片或文件（支持拖放 / ⌘V）</div>
                   </div>
                 </button>
                 <button type="button" class="t3-plus-sub-btn" data-pop-open-path title="附加本地文件或目录路径">本地路径</button>
               </div>`
            : ""
        }
        ${
          showAtOption
            ? `<button type="button" class="t3-pop-item t3-plus-item" role="menuitem" data-pop-insert-at>
                 ${SVG.at}
                 <div class="t3-pop-item-main">
                   <div class="t3-pop-item-title">点名群成员</div>
                   <div class="t3-pop-item-desc">定向发送给指定协作角色</div>
                 </div>
                 <span class="t3-pop-kbd">@</span>
               </button>`
            : ""
        }
        ${
          showRefChatOption
            ? `<button type="button" class="t3-pop-item t3-plus-item" role="menuitem" data-pop-ref-chat>
                 ${SVG.refChat}
                 <div class="t3-pop-item-main">
                   <div class="t3-pop-item-title">引用历史对话</div>
                   <div class="t3-pop-item-desc">附加其他协作对话上下文</div>
                 </div>
               </button>`
            : ""
        }
        <button type="button" class="t3-pop-item t3-plus-item" role="menuitem" data-pop-slash>
          ${SVG.slash}
          <div class="t3-pop-item-main">
            <div class="t3-pop-item-title">快捷命令</div>
            <div class="t3-pop-item-desc">切换模式、打开工具或操作会话</div>
          </div>
          <span class="t3-pop-kbd">/</span>
        </button>
      </div>`;

    t3Popover.querySelector("[data-pop-upload-file]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeT3Popover();
      if (fileInput) {
        fileInput.value = "";
        fileInput.click();
      }
    });
    t3Popover.querySelector("[data-pop-open-path]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      openLocalPathAttachView();
    });
    t3Popover.querySelector("[data-pop-insert-at]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeT3Popover();
      onInsertAt?.();
    });
    t3Popover.querySelector("[data-pop-ref-chat]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeAllPopovers();
      onOpenRefChatPicker?.();
    });
    t3Popover.querySelector("[data-pop-slash]")?.addEventListener("click", (ev) => {
      ev.stopPropagation();
      closeT3Popover();
      if (!input.value.startsWith("/")) {
        input.value = "/";
        state.drafts.set(draftKey, "/");
        autoResizeTextarea(input);
        syncExpandBtnVisibility();
      }
      input.focus();
      try {
        input.setSelectionRange(input.value.length, input.value.length);
      } catch {}
      syncSlashMenu();
    });
  };

  // Unified "+" Insert Menu popover
  plusBtn?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (isPopoverOpen("plus")) {
      closeT3Popover();
      return;
    }
    closeSlashMenu();
    renderPlusMenuPopover();
  });

  // Unified Model / CLI Engine / Reasoning Effort / Execution Mode Config popover (⌘⇧M)
  const toggleUnifiedModelConfigPopover = (ev) => {
    ev?.stopPropagation?.();
    if (isPopoverOpen("model")) {
      closeT3Popover();
      return;
    }
    closeSlashMenu();
    if (state.openQueuePopover) closeQueuePopover();
    if (plusBtn) {
      plusBtn.classList.remove("active");
      plusBtn.setAttribute("aria-expanded", "false");
    }
    if (!t3Popover) return;
    resetModelPopoverLayout();
    openPopoverKind = "model";
    t3Popover.classList.add("is-model-popover");
    t3Popover.classList.remove("hidden");
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      modelPopoverResizeHandler = () => {
        if (!box.isConnected || !isPopoverOpen("model")) {
          resetModelPopoverLayout();
          return;
        }
        fitModelPopoverToViewport({ allowFlip: true });
      };
      window.addEventListener("resize", modelPopoverResizeHandler);
    }
    const SHORT_MODE_LABELS = { auto: "Auto", plan: "Plan", "accept-edits": "Edits" };
    let viewingCliProvider = describeActiveModel(curModel, curEffort, curProvider).cliProvider;
    let searchQuery = "";
    let isRefreshing = false;

    const renderPopoverView = ({ focusSearch = false } = {}) => {
      if (openPopoverKind !== "model" || !t3Popover) return;
      const activeInfo = describeActiveModel(curModel, curEffort, curProvider);
      const activeMode = MODE_META[curMode] ? curMode : "auto";
      const allProviders = getSortedProvidersList();
      const visibleProviders = allProviders.filter(
        (p) =>
          isProviderConnected(p) ||
          p.available !== false ||
          p.id === activeInfo.cliProvider ||
          p.id === viewingCliProvider,
      );
      if (!visibleProviders.some((p) => p.id === viewingCliProvider)) {
        viewingCliProvider = visibleProviders[0]?.id || "agy";
      }
      const viewingProviderInfo =
        visibleProviders.find((p) => p.id === viewingCliProvider) || getProviderInfo(viewingCliProvider);
      const isViewingUnconnected = Boolean(
        viewingProviderInfo &&
          viewingProviderInfo.available !== false &&
          !isProviderConnected(viewingProviderInfo),
      );
      const families = getModelFamilies(viewingCliProvider);
      const isViewingActiveProvider = viewingCliProvider === activeInfo.cliProvider;
      const effortLevels =
        isViewingActiveProvider && !isViewingUnconnected ? sortEffortLevels(activeInfo.availableEfforts) : [];

      const providerTabsHtml = visibleProviders
        .map((p) => {
          const isTabActive = p.id === viewingCliProvider;
          const isUnavail = p.available === false;
          const isUnconnected = !isUnavail && !isProviderConnected(p);
          const displayName = getCliProviderDisplayName(p.id);
          const verShort = formatCliVersionShort(p.version);
          const tabTipParts = [displayName];
          if (verShort) tabTipParts.push(verShort);
          if (isUnavail) {
            tabTipParts.push(p.error || "未检测到本地 CLI，请检查安装与配置");
          } else if (isUnconnected) {
            const cnt = Number.isFinite(Number(p.modelCount)) ? Number(p.modelCount) : Array.isArray(p.models) ? p.models.length : 0;
            tabTipParts.push(cnt > 0 ? `已检测到（${cnt} 个模型），点击一键接入` : "已检测到，点击一键接入");
          } else if (p.defaultModel) {
            tabTipParts.push(`默认模型: ${p.defaultModel}`);
          }
          return `<button type="button" class="t3-mc-provider-tab${isTabActive ? " active" : ""}${isUnavail ? " is-unavailable" : ""}${isUnconnected ? " is-unconnected" : ""}" role="tab" aria-selected="${isTabActive ? "true" : "false"}" data-pop-cli-provider="${esc(p.id)}" title="${esc(tabTipParts.join(" · "))}"><span>${esc(displayName)}</span>${isUnconnected ? '<span class="t3-mc-provider-dot" aria-hidden="true"></span>' : ""}</button>`;
        })
        .join("");

      t3Popover.classList.add("is-model-popover");
      t3Popover.classList.remove("hidden");
      t3Popover.innerHTML = `
        <div class="t3-mc-header">
          <div class="t3-mc-provider-tabs" role="tablist" aria-label="CLI 引擎">${providerTabsHtml}</div>
          <button type="button" class="t3-mc-refresh-btn" data-pop-refresh-models${isRefreshing ? " disabled" : ""} title="重新扫描本地 CLI 与模型列表" aria-label="刷新模型列表">${SVG.refresh}</button>
        </div>
        ${
          curTargetLabel
            ? `<div class="t3-mc-target-hint">配置对象：@${esc(curTargetLabel)}</div>`
            : ""
        }
        ${
          !isViewingUnconnected
            ? `<div class="t3-mc-search">
                 <input type="search" class="t3-mc-search-input" data-pop-model-search value="${esc(searchQuery)}" placeholder="搜索 ${esc(getCliProviderDisplayName(viewingCliProvider))} 模型..." aria-label="搜索模型" />
               </div>`
            : ""
        }
        <div class="t3-mc-list" role="listbox" aria-label="模型" data-pop-model-list></div>
        <div class="t3-mc-footer">
          ${
            effortLevels.length
              ? `<div class="t3-mc-row">
                   <span class="t3-mc-row-label">推理</span>
                   <div class="t3-mc-opts" role="radiogroup" aria-label="推理深度">
                     ${effortLevels
                       .map((lv) => {
                         const isAct = activeInfo.effort === lv;
                         const fullLabel = EFFORT_LABELS[lv] || lv;
                         return `<button type="button" class="t3-mc-opt ${isAct ? "active" : ""}" role="radio" aria-checked="${isAct ? "true" : "false"}" data-pick-effort="${esc(lv)}" title="${esc(fullLabel)}">${esc(SHORT_EFFORT_LABELS[lv] || fullLabel)}</button>`;
                       })
                       .join("")}
                   </div>
                 </div>`
              : ""
          }
          <div class="t3-mc-row">
            <span class="t3-mc-row-label">模式</span>
            <div class="t3-mc-opts" role="radiogroup" aria-label="执行模式">
              ${["auto", "plan", "accept-edits"]
                .map((mKey) => {
                  const info = MODE_META[mKey];
                  const isAct = activeMode === mKey;
                  const toneCls = mKey === "plan" ? "is-plan" : mKey === "accept-edits" ? "is-edits" : "";
                  return `<button type="button" class="t3-mc-opt ${isAct ? "active" : ""} ${toneCls}" role="radio" aria-checked="${isAct ? "true" : "false"}" data-pick-mode="${esc(mKey)}" title="${esc(info.desc)}">${esc(SHORT_MODE_LABELS[mKey] || info.label)}</button>`;
                })
                .join("")}
            </div>
          </div>
        </div>`;

      const renderModelList = (filterQ = "") => {
        const listWrap = t3Popover.querySelector("[data-pop-model-list]");
        if (!listWrap) return;

        if (isViewingUnconnected) {
          const displayName = getCliProviderDisplayName(viewingCliProvider);
          const verShort = formatCliVersionShort(viewingProviderInfo.version);
          const detectedCount =
            Number.isFinite(Number(viewingProviderInfo.modelCount)) && Number(viewingProviderInfo.modelCount) > 0
              ? Number(viewingProviderInfo.modelCount)
              : Array.isArray(viewingProviderInfo.models) && viewingProviderInfo.models.length > 0
                ? viewingProviderInfo.models.length
                : families.length;
          const metaText = [
            verShort,
            detectedCount > 0 ? `发现 ${detectedCount} 个模型` : "可读取本地配置与模型",
          ]
            .filter(Boolean)
            .join("，");
          const binPath = viewingProviderInfo.binaryPath || viewingProviderInfo.binPath || "";
          const isConnectingHere = state.cliProvidersUi.busyIds.has(viewingCliProvider);
          listWrap.innerHTML = `
            <div class="t3-mc-connect-panel">
              <div class="t3-mc-connect-title">已检测到本机 ${esc(displayName)}${metaText ? `（${esc(metaText)}）` : ""}</div>
              ${binPath ? `<div class="t3-mc-connect-path mono truncate" title="${esc(binPath)}">${esc(binPath)}</div>` : ""}
              <div class="t3-mc-connect-actions">
                <button type="button" class="btn btn-primary btn-xs" data-pop-connect-provider="${esc(viewingCliProvider)}"${isConnectingHere ? " disabled" : ""}>${isConnectingHere ? "接入中..." : "一键接入"}</button>
                <button type="button" class="btn btn-ghost btn-xs" data-pop-open-cli-settings>前往配置</button>
              </div>
            </div>`;
          const popConnectBtn = listWrap.querySelector("[data-pop-connect-provider]");
          popConnectBtn?.addEventListener("click", async (e) => {
            e.stopPropagation();
            const pid = popConnectBtn.getAttribute("data-pop-connect-provider");
            if (!pid) return;
            popConnectBtn.disabled = true;
            popConnectBtn.textContent = "接入中...";
            const res = await connectCliProvider(pid);
            if (isPopoverOpen("model")) {
              renderPopoverView({ focusSearch: Boolean(res?.ok) });
            }
          });
          listWrap.querySelector("[data-pop-open-cli-settings]")?.addEventListener("click", (e) => {
            e.stopPropagation();
            closeT3Popover();
            openSettingsModal("config");
            setTimeout(() => {
              document.getElementById("cliProvidersSection")?.scrollIntoView({ behavior: "smooth", block: "start" });
            }, 60);
          });
          return;
        }

        const q = filterQ.trim().toLowerCase();
        const knownProviders = ["Google", "Anthropic", "OpenAI", "Orchestrator", "Other"];
        const extraProviders = [...new Set(families.map((f) => f.provider).filter((p) => p && !knownProviders.includes(p)))];
        const subProviders = [...knownProviders, ...extraProviders];

        const noticeHtml =
          viewingProviderInfo?.available === false
            ? `<div class="t3-mc-notice">${esc(viewingProviderInfo.error || `${getCliProviderDisplayName(viewingCliProvider)} 当前不可用，请检查本地 CLI 安装与配置`)}</div>`
            : "";

        const matchFamily = (f) => {
          if (!q) return true;
          const variantHaystack = (f.variants || [])
            .map((v) => `${v.id || ""} ${v.label || ""} ${v.description || ""}`)
            .join(" ");
          return `${f.baseLabel} ${f.baseId} ${f.description || ""} ${f.provider || ""} ${variantHaystack}`
            .toLowerCase()
            .includes(q);
        };

        const groups = subProviders
          .map((prov) => families.filter((f) => (f.provider || "Other") === prov && matchFamily(f)))
          .filter((items) => items.length > 0);

        const html = groups
          .map((items) =>
            items
              .map((f) => {
                const isActive = isViewingActiveProvider && f.baseId === activeInfo.baseId;
                const itemTitle = [f.baseId, f.description].filter(Boolean).join(" — ");
                return `<button type="button" class="t3-mc-item ${isActive ? "active" : ""}" data-pick-family="${esc(f.baseId)}" role="option" aria-selected="${isActive ? "true" : "false"}" title="${esc(itemTitle)}">
                  <span class="t3-mc-item-main">
                    <span class="t3-mc-item-top">
                      <span class="t3-mc-item-label">${esc(f.baseLabel)}</span>
                      ${f.isDefault ? '<span class="t3-mc-default-tag">默认</span>' : ""}
                    </span>
                    ${f.description ? `<span class="t3-mc-item-desc">${esc(f.description)}</span>` : ""}
                  </span>
                  ${isActive ? `<span class="t3-mc-check" aria-hidden="true">${SVG.check}</span>` : ""}
                </button>`;
              })
              .join(""),
          )
          .join('<div class="t3-mc-divider" role="separator"></div>');

        const emptyText =
          families.length === 0
            ? viewingProviderInfo?.available === false
              ? "未发现可用模型"
              : "未发现可用模型，点击右上角刷新重试"
            : "无匹配模型";
        listWrap.innerHTML = `${noticeHtml}${html || `<div class="t3-mc-empty">${esc(emptyText)}</div>`}`;

        listWrap.querySelectorAll("[data-pick-family]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const baseId = btn.getAttribute("data-pick-family");
            const pickedFam = families.find((x) => x.baseId === baseId);
            const desiredEffort = isViewingActiveProvider
              ? activeInfo.effort
              : pickedFam?.defaultEffort || getProviderDefaultEffort(viewingCliProvider, baseId) || "";
            const resolved = resolveModelForFamilyAndEffort(baseId, desiredEffort, viewingCliProvider);
            closeT3Popover();
            if (onUpdateSettings) {
              await onUpdateSettings({
                provider: resolved.provider,
                model: resolved.model,
                effort: resolved.effort,
              });
            }
            focusComposerInput();
          });
        });
      };

      t3Popover.querySelectorAll("[data-pop-cli-provider]").forEach((tabBtn) => {
        tabBtn.addEventListener("click", (e) => {
          e.stopPropagation();
          const nextCli = normalizeCliProviderId(tabBtn.getAttribute("data-pop-cli-provider"));
          if (nextCli === viewingCliProvider) return;
          viewingCliProvider = nextCli;
          searchQuery = "";
          renderPopoverView({ focusSearch: false });
        });
      });

      t3Popover.querySelector("[data-pop-refresh-models]")?.addEventListener("click", async (e) => {
        e.stopPropagation();
        if (isRefreshing) return;
        isRefreshing = true;
        renderPopoverView({ focusSearch: false });
        try {
          await loadModelsAndProvidersCatalog({ force: true });
          showToast("已刷新本地引擎与模型目录");
        } catch (err) {
          showToast(`刷新模型目录失败: ${err.message}`, true);
        } finally {
          isRefreshing = false;
          if (isPopoverOpen("model")) {
            renderPopoverView({ focusSearch: false });
          }
        }
      });

      t3Popover.querySelectorAll("[data-pick-mode]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const nextMode = btn.getAttribute("data-pick-mode");
          closeT3Popover();
          if (onUpdateSettings) {
            await onUpdateSettings({ mode: nextMode });
          }
          focusComposerInput();
        });
      });

      t3Popover.querySelectorAll("[data-pick-effort]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const lv = btn.getAttribute("data-pick-effort");
          closeT3Popover();
          if (onUpdateSettings) {
            if (activeInfo.effortMode === "flag") {
              await onUpdateSettings({ effort: lv });
            } else {
              const resolved = resolveModelForFamilyAndEffort(activeInfo.baseId, lv, activeInfo.cliProvider);
              await onUpdateSettings({
                provider: resolved.provider,
                model: resolved.model,
                effort: resolved.effort || lv,
              });
            }
          }
          focusComposerInput();
        });
      });

      renderModelList(searchQuery);
      fitModelPopoverToViewport({ allowFlip: true });
      const searchEl = t3Popover.querySelector("[data-pop-model-search]");
      searchEl?.addEventListener("input", () => {
        searchQuery = searchEl.value;
        renderModelList(searchQuery);
        fitModelPopoverToViewport({ allowFlip: false });
      });
      searchEl?.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          closeT3Popover();
          focusComposerInput();
        }
      });
      if (focusSearch && !isMobileTouchDevice()) {
        setTimeout(() => searchEl?.focus(), 10);
      }
    };

    renderPopoverView({ focusSearch: true });
    if (!Array.isArray(state.providers) || state.providers.length === 0) {
      void loadModelsAndProvidersCatalog().then(() => {
        if (isPopoverOpen("model")) renderPopoverView({ focusSearch: false });
      });
    }
  };

  const syncModelSettings = (next = {}) => {
    if (!next || typeof next !== "object") return;
    if (next.provider !== undefined) curProvider = normalizeCliProviderId(next.provider);
    if (next.model !== undefined) curModel = String(next.model || "").trim();
    if (next.effort !== undefined) curEffort = String(next.effort || "").trim().toLowerCase();
    if (next.mode !== undefined) curMode = MODE_META[next.mode] ? next.mode : "auto";
    if (next.targetMemberLabel !== undefined) curTargetLabel = String(next.targetMemberLabel || "").trim();

    const triggerMeta = buildComposerModelTriggerMeta({
      provider: curProvider,
      model: curModel,
      effort: curEffort,
      mode: curMode,
      targetMemberLabel: curTargetLabel,
    });
    const modelBtnEl = container.querySelector("[data-t3-model-btn]");
    if (modelBtnEl) {
      modelBtnEl.innerHTML = triggerMeta.buttonInnerHtml;
      modelBtnEl.title = triggerMeta.title;
    }
    const modeSlot = container.querySelector("[data-t3-mode-badge-slot]");
    if (modeSlot) {
      modeSlot.innerHTML = triggerMeta.modeBadgeHtml;
      modeSlot.querySelector("[data-t3-mode-badge]")?.addEventListener("click", toggleUnifiedModelConfigPopover);
    }
    box.classList.toggle("is-plan-mode", triggerMeta.isPlan);
  };

  container.querySelector("[data-t3-model-btn]")?.addEventListener("click", toggleUnifiedModelConfigPopover);
  container.querySelector("[data-t3-mode-badge]")?.addEventListener("click", toggleUnifiedModelConfigPopover);

  // Unified Home Workspace & Working Directory (CWD) Flat Menu Popover (Codex / Antigravity)
  wsCwdBtn?.addEventListener("click", (ev) => {
    ev.stopPropagation();
    if (isPopoverOpen("ws-cwd")) {
      closeT3Popover();
      return;
    }
    closeSlashMenu();
    if (state.openQueuePopover) closeQueuePopover();
    if (plusBtn) {
      plusBtn.classList.remove("active");
      plusBtn.setAttribute("aria-expanded", "false");
    }
    openPopoverKind = "ws-cwd";

    const activeId = activeWorkspace?.id || "";
    const isUngroupedPicked = !activeId || activeId === WORKSPACE_NONE;
    const normCurrent = normalizeCwdPath(cwd);
    const suggestions = getCwdSuggestions(cwd, activeWorkspace);

    const wsItemsHtml = (state.workspaces || [])
      .map((ws) => {
        const isAct = ws.id === activeId;
        return `
          <button type="button" class="t3-wsp-item ${isAct ? "active" : ""}" data-pick-new-ws="${esc(ws.id)}" role="menuitemradio" aria-checked="${isAct ? "true" : "false"}" title="${esc(formatWorkspaceFoldersTooltip(ws))}">
            <span class="t3-wsp-icon" aria-hidden="true">${SVG.folderSm}</span>
            <span class="t3-wsp-main"><span class="t3-wsp-name">${esc(ws.name)}</span></span>
            ${isAct ? `<span class="t3-wsp-check" aria-hidden="true">${SVG.check}</span>` : ""}
          </button>`;
      })
      .join("");

    const cwdItemsHtml = suggestions.length
      ? `
        <div class="t3-wsp-divider" role="separator"></div>
        <div class="t3-wsp-sec-label">目录</div>
        <div class="t3-wsp-list" role="group" aria-label="工作目录">
          ${suggestions
            .map((item) => {
              const isAct = Boolean(normCurrent && normalizeCwdPath(item.path) === normCurrent);
              const compactPath = formatCompactCwdPath(item.path);
              return `
              <button type="button" class="t3-wsp-item is-dir ${isAct ? "active" : ""}" data-pick-cwd="${esc(item.path)}" role="menuitemradio" aria-checked="${isAct ? "true" : "false"}" title="${esc(item.path)}">
                <span class="t3-wsp-icon" aria-hidden="true">${SVG.folderSm}</span>
                <span class="t3-wsp-main">
                  <span class="t3-wsp-name">${esc(item.label)}</span>
                  <span class="t3-wsp-path">${esc(compactPath)}</span>
                </span>
                ${isAct ? `<span class="t3-wsp-check" aria-hidden="true">${SVG.check}</span>` : ""}
              </button>`;
            })
            .join("")}
        </div>`
      : "";

    resetModelPopoverLayout();
    wsCwdBtn.classList.add("is-open");
    wsCwdBtn.setAttribute("aria-expanded", "true");
    t3Popover.classList.add("is-ws-picker-popover");
    t3Popover.classList.remove("hidden");
    t3Popover.innerHTML = `
      <div class="t3-wsp-scroll">
        <div class="t3-wsp-sec-label">工作区</div>
        <div class="t3-wsp-list" role="group" aria-label="工作区">
          <button type="button" class="t3-wsp-item ${isUngroupedPicked ? "active" : ""}" data-pick-new-ws="${WORKSPACE_NONE}" role="menuitemradio" aria-checked="${isUngroupedPicked ? "true" : "false"}">
            <span class="t3-wsp-icon" aria-hidden="true">${SVG.layers}</span>
            <span class="t3-wsp-main"><span class="t3-wsp-name">未分组</span></span>
            ${isUngroupedPicked ? `<span class="t3-wsp-check" aria-hidden="true">${SVG.check}</span>` : ""}
          </button>
          ${wsItemsHtml}
        </div>
        ${cwdItemsHtml}
      </div>
      <div class="t3-wsp-divider" role="separator"></div>
      <div class="t3-wsp-footer">
        <button type="button" class="t3-wsp-item t3-wsp-action" data-pop-toggle-custom-cwd>
          <span class="t3-wsp-icon" aria-hidden="true">${SVG.terminal}</span>
          <span class="t3-wsp-main"><span class="t3-wsp-name">自定义路径…</span></span>
        </button>
        <div class="t3-wsp-custom-wrap hidden" data-pop-custom-cwd-wrap>
          <input type="text" class="t3-wsp-custom-input" data-pop-cwd-input value="${esc(cwd || "")}" placeholder="输入路径，按 Enter 应用" aria-label="自定义目录路径" />
          <button type="button" class="t3-wsp-custom-apply" data-pop-save-cwd>应用</button>
        </div>
        <button type="button" class="t3-wsp-item t3-wsp-action" data-pop-create-ws>
          <span class="t3-wsp-icon" aria-hidden="true">${SVG.plus}</span>
          <span class="t3-wsp-main"><span class="t3-wsp-name">新建工作区</span></span>
        </button>
      </div>`;

    fitModelPopoverToViewport({ allowFlip: true });
    if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
      modelPopoverResizeHandler = () => {
        if (!box.isConnected || !isPopoverOpen("ws-cwd")) {
          resetModelPopoverLayout();
          return;
        }
        fitModelPopoverToViewport({ allowFlip: true });
      };
      window.addEventListener("resize", modelPopoverResizeHandler);
    }

    t3Popover.querySelectorAll("[data-pick-new-ws]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const nextWsId = btn.getAttribute("data-pick-new-ws") || "";
        closeT3Popover();
        if (onUpdateSettings) {
          await onUpdateSettings({ workspaceId: nextWsId });
        }
        focusComposerInput();
      });
    });

    t3Popover.querySelector("[data-pop-create-ws]")?.addEventListener("click", () => {
      closeT3Popover();
      openWorkspaceModal({
        initialFolders: cwd ? [cwd] : [],
        onCreated: (ws) => {
          if (ws?.id && onUpdateSettings) {
            onUpdateSettings({ workspaceId: ws.id });
          }
        },
      });
    });

    t3Popover.querySelectorAll("[data-pick-cwd]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const picked = btn.getAttribute("data-pick-cwd") || "";
        if (!picked) return;
        closeT3Popover();
        if (onUpdateSettings) {
          await onUpdateSettings({ cwd: picked });
        }
        focusComposerInput();
      });
    });

    const toggleCustomBtn = t3Popover.querySelector("[data-pop-toggle-custom-cwd]");
    const customWrap = t3Popover.querySelector("[data-pop-custom-cwd-wrap]");
    const cwdInput = t3Popover.querySelector("[data-pop-cwd-input]");
    const saveCwd = async () => {
      const nextCwd = cwdInput?.value?.trim() || "";
      if (!nextCwd) return;
      closeT3Popover();
      if (onUpdateSettings) {
        await onUpdateSettings({ cwd: nextCwd });
      }
      focusComposerInput();
    };
    toggleCustomBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      toggleCustomBtn.classList.add("hidden");
      customWrap?.classList.remove("hidden");
      fitModelPopoverToViewport({ allowFlip: false });
      cwdInput?.focus();
      cwdInput?.select();
    });
    t3Popover.querySelector("[data-pop-save-cwd]")?.addEventListener("click", saveCwd);
    cwdInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        saveCwd();
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        closeT3Popover();
        focusComposerInput();
      }
    });
  });

  // Expand / collapse multiline editor
  expandBtn?.addEventListener("click", () => {
    if (state.composerExpanded.has(draftKey)) state.composerExpanded.delete(draftKey);
    else state.composerExpanded.add(draftKey);
    const expanded = state.composerExpanded.has(draftKey);
    box.classList.toggle("is-expanded", expanded);
    expandBtn.innerHTML = expanded ? SVG.shrink : SVG.expand;
    expandBtn.title = expanded ? "收起输入框" : "展开多行编辑";
    autoResizeTextarea(input);
    syncExpandBtnVisibility();
    input.focus();
  });

  // Inline Stop button
  container.querySelector("[data-t3-inline-stop]")?.addEventListener("click", () => {
    onAbort?.();
  });

  // Voice Dictation button (macOS Native Speech Bridge / Web Speech API via window.WorkbenchVoiceInput)
  const voiceBtn = container.querySelector("[data-t3-voice-btn]");
  const voiceRefineBtn = container.querySelector("[data-t3-voice-refine-btn]");
  const voiceRefineHost = container.querySelector("[data-t3-voice-refine-host]");
  const resolvedVoiceChatId =
    String(chatId || "").trim() ||
    (paneKind === "chat" && String(draftKey || "").startsWith("chat:") ? String(draftKey).slice(5) : "");
  const syncComposerAfterVoiceMutation = () => {
    state.drafts.set(draftKey, input.value);
    autoResizeTextarea(input);
    syncExpandBtnVisibility();
    refreshCharMeta();
    syncT3SendState();
    onInputChange?.();
  };
  voiceCtrl =
    voiceBtn && window.WorkbenchVoiceInput?.attach
      ? window.WorkbenchVoiceInput.attach(voiceBtn, input, {
          lang: "zh-CN",
          showToast,
          manualRefineBtnEl: voiceRefineBtn,
          refineHostEl: voiceRefineHost,
          getRefineConfig: () => ({
            refineEnabled: state.config?.voice?.refineEnabled !== false,
            refineMode: state.config?.voice?.refineMode || state.config?.voice?.mode || "auto",
            processTimeoutMs: state.config?.voice?.processTimeoutMs,
          }),
          getRefineContext: () => {
            const liveChat =
              paneKind === "chat" && resolvedVoiceChatId
                ? state.chats.find((c) => c.id === resolvedVoiceChatId) || null
                : null;
            const liveWs = liveChat ? resolveChatWorkspace(liveChat) : activeWorkspace;
            const liveCwd =
              paneKind === "new" && typeof getEffectiveNewChatSettings === "function"
                ? getEffectiveNewChatSettings().cwd || cwd || ""
                : liveChat?.defaultCwd || cwd || "";
            return {
              chatId: paneKind === "chat" ? resolvedVoiceChatId : "",
              cwd: liveCwd,
              workspaceName: liveWs?.name || "",
              workspaceId: liveWs?.id || liveChat?.workspaceId || "",
            };
          },
          refineRequest: (payload, { signal } = {}) =>
            api("/api/voice/refine", {
              method: "POST",
              body: JSON.stringify(payload),
              signal,
            }),
          onTranscript: syncComposerAfterVoiceMutation,
          onValueChange: syncComposerAfterVoiceMutation,
        })
      : null;

  // Slash Command Palette (dynamic to include loaded extension Prompt templates)
  const getLiveCommands = () => getSlashCommandsForPane(paneKind);
  const renderSlashPopover = () => {
    if (!slashPopover) return;
    const sm = state.slashMenu;
    if (!sm.open || sm.draftKey !== draftKey || !sm.items.length) {
      slashPopover.classList.add("hidden");
      slashPopover.innerHTML = "";
      return;
    }
    slashPopover.classList.remove("hidden");
    slashPopover.innerHTML = `
      <div class="gc-mention-head">快捷命令 <span class="muted">↑↓ 切换 · Enter 执行</span></div>
      <div class="gc-mention-list">
        ${sm.items
          .map(
            (c, idx) => `
          <button type="button" class="t3-slash-opt ${idx === sm.activeIndex ? "active" : ""}" data-slash-idx="${idx}" role="option">
            <span class="t3-slash-cmd mono">${esc(c.cmd.trim())}</span>
            <div class="t3-slash-text">
              <div class="t3-slash-title">${esc(c.title)}</div>
              <div class="t3-slash-desc">${esc(c.desc)}</div>
            </div>
          </button>`,
          )
          .join("")}
      </div>`;

    slashPopover.querySelectorAll("[data-slash-idx]").forEach((opt) => {
      opt.addEventListener("mousedown", (ev) => {
        ev.preventDefault();
        const idx = Number(opt.getAttribute("data-slash-idx"));
        if (sm.items[idx]) pickSlashCommand(sm.items[idx]);
      });
      opt.addEventListener("mouseenter", () => {
        const idx = Number(opt.getAttribute("data-slash-idx"));
        state.slashMenu.activeIndex = idx;
        slashPopover.querySelectorAll("[data-slash-idx]").forEach((el, i) => el.classList.toggle("active", i === idx));
      });
    });
  };

  const pickSlashCommand = async (item) => {
    closeSlashMenu();
    if (!item) return;
    voiceCtrl?.cancelRefine?.();
    if (item.immediate) {
      input.value = "";
      state.drafts.set(draftKey, "");
      autoResizeTextarea(input);
      syncExpandBtnVisibility();
      refreshCharMeta();
      syncT3SendState();
      onInputChange?.();
      await onSlashCommand?.(item.cmd.trim(), "");
      return;
    }
    if (item.isTemplate && item.prompt) {
      input.value = item.prompt;
      state.drafts.set(draftKey, item.prompt);
      autoResizeTextarea(input);
      syncExpandBtnVisibility();
      refreshCharMeta();
      syncT3SendState();
      onInputChange?.();
      input.focus();
      try {
        input.setSelectionRange(item.prompt.length, item.prompt.length);
      } catch {}
      return;
    }
    input.value = item.cmd;
    state.drafts.set(draftKey, item.cmd);
    autoResizeTextarea(input);
    syncExpandBtnVisibility();
    refreshCharMeta();
    syncT3SendState();
    onInputChange?.();
    input.focus();
    try {
      input.setSelectionRange(item.cmd.length, item.cmd.length);
    } catch {}
  };

  const syncSlashMenu = () => {
    const commands = getLiveCommands();
    if (!commands.length) return;
    const val = input.value;
    if (!val.startsWith("/") || val.includes("\n")) {
      if (state.slashMenu.open && state.slashMenu.draftKey === draftKey) closeSlashMenu();
      return;
    }
    // If user already typed arguments after space (e.g. "/subtask 查日志"), hide menu
    if (val.includes(" ")) {
      if (state.slashMenu.open && state.slashMenu.draftKey === draftKey) closeSlashMenu();
      return;
    }
    const q = val.slice(1).toLowerCase();
    const matched = commands.filter(
      (c) => c.cmd.toLowerCase().includes(`/${q}`) || c.title.toLowerCase().includes(q) || c.desc.toLowerCase().includes(q),
    );
    if (!matched.length) {
      closeSlashMenu();
      return;
    }
    closeT3Popover();
    state.slashMenu = {
      open: true,
      draftKey,
      query: q,
      activeIndex: Math.min(state.slashMenu.activeIndex || 0, matched.length - 1),
      items: matched,
    };
    renderSlashPopover();
  };

  // Close popovers when clicking outside
  const onDocClick = (ev) => {
    if (!box.isConnected) {
      document.removeEventListener("click", onDocClick);
      return;
    }
    if (
      isPopoverOpen() &&
      !ev.target.closest("[data-t3-popover]") &&
      !ev.target.closest("[data-t3-plus-btn],[data-t3-model-btn],[data-t3-mode-badge],[data-t3-ws-cwd-btn],[data-t3-ws-btn],[data-t3-cwd-btn]")
    ) {
      closeT3Popover();
    }
  };
  document.addEventListener("click", onDocClick);

  const handleSubmit = async () => {
    voiceCtrl?.cancelRefine?.();
    voiceCtrl?.stop?.();
    const raw = input.value.trim();
    // Intercept parameterized or bare slash commands when submitted
    if (raw.startsWith("/") && onSlashCommand) {
      const m = raw.match(/^(\/[a-z-]+)(?:\s+([\s\S]*))?$/i);
      if (m) {
        const cmd = m[1].toLowerCase();
        const arg = (m[2] || "").trim();
        const known = getLiveCommands().find((c) => c.cmd.trim().toLowerCase() === cmd);
        if (known) {
          if (known.isTemplate && known.prompt) {
            const expanded = arg ? `${known.prompt}\n\n${arg}` : known.prompt;
            input.value = expanded;
            state.drafts.set(draftKey, expanded);
            closeAllPopovers();
            pushInputHistory(draftKey, expanded);
            await onSend?.();
            return;
          }
          closeAllPopovers();
          input.value = "";
          state.drafts.set(draftKey, "");
          autoResizeTextarea(input);
          syncExpandBtnVisibility();
          refreshCharMeta();
          syncT3SendState();
          onInputChange?.();
          await onSlashCommand(cmd, arg);
          return;
        }
      }
    }
    closeAllPopovers();
    if (raw) pushInputHistory(draftKey, raw);
    await onSend?.();
  };

  input.addEventListener("input", () => {
    syncExpandBtnVisibility();
    refreshCharMeta();
    syncT3SendState();
    syncSlashMenu();
    onInputChange?.();
  });

  input.addEventListener("keydown", async (ev) => {
    if (ev.isComposing || ev.keyCode === 229) return;

    // 1. Shift+Tab -> fast Plan <-> Auto mode toggle (T3 Code / Claude Code shortcut)
    if (ev.key === "Tab" && ev.shiftKey && onUpdateSettings) {
      ev.preventDefault();
      const nextMode = (curMode || "auto") === "plan" ? "auto" : "plan";
      await onUpdateSettings({ mode: nextMode });
      return;
    }

    // 2. Pane-specific pre-keydown hook (e.g. Master @mention menu)
    if (onBeforeKeydown && onBeforeKeydown(ev) === true) {
      return;
    }

    // 3. Slash command menu navigation
    if (state.slashMenu.open && state.slashMenu.draftKey === draftKey && state.slashMenu.items.length > 0) {
      if (ev.key === "ArrowDown") {
        ev.preventDefault();
        state.slashMenu.activeIndex = (state.slashMenu.activeIndex + 1) % state.slashMenu.items.length;
        renderSlashPopover();
        return;
      }
      if (ev.key === "ArrowUp") {
        ev.preventDefault();
        state.slashMenu.activeIndex =
          (state.slashMenu.activeIndex - 1 + state.slashMenu.items.length) % state.slashMenu.items.length;
        renderSlashPopover();
        return;
      }
      if (ev.key === "Enter" || ev.key === "Tab") {
        ev.preventDefault();
        await pickSlashCommand(state.slashMenu.items[state.slashMenu.activeIndex]);
        return;
      }
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        closeSlashMenu();
        return;
      }
    }

    // 4. Close open T3 or queue popover on Escape
    if (ev.key === "Escape" && state.openQueuePopover) {
      ev.preventDefault();
      ev.stopPropagation();
      closeQueuePopover();
      return;
    }
    if (ev.key === "Escape" && isPopoverOpen()) {
      ev.preventDefault();
      ev.stopPropagation();
      closeT3Popover();
      return;
    }

    // 5. Input History recall with ArrowUp / ArrowDown when at start/end of single-line or empty prompt
    const hist = state.inputHistory.get(draftKey) || [];
    if (ev.key === "ArrowUp" && hist.length > 0 && input.selectionStart === 0 && input.selectionEnd === 0 && (!input.value || !input.value.includes("\n"))) {
      ev.preventDefault();
      const cur = state.inputHistoryCursor.has(draftKey) ? state.inputHistoryCursor.get(draftKey) : hist.length;
      const nextIdx = Math.max(0, cur - 1);
      state.inputHistoryCursor.set(draftKey, nextIdx);
      voiceCtrl?.cancelRefine?.();
      input.value = hist[nextIdx] || "";
      state.drafts.set(draftKey, input.value);
      autoResizeTextarea(input);
      syncExpandBtnVisibility();
      refreshCharMeta();
      syncT3SendState();
      onInputChange?.();
      try {
        input.setSelectionRange(0, 0);
      } catch {}
      return;
    }
    if (ev.key === "ArrowDown" && hist.length > 0 && state.inputHistoryCursor.has(draftKey)) {
      const cur = state.inputHistoryCursor.get(draftKey);
      if (cur < hist.length && input.selectionStart === input.value.length && !input.value.includes("\n")) {
        ev.preventDefault();
        const nextIdx = cur + 1;
        state.inputHistoryCursor.set(draftKey, nextIdx);
        voiceCtrl?.cancelRefine?.();
        input.value = nextIdx < hist.length ? hist[nextIdx] : "";
        state.drafts.set(draftKey, input.value);
        autoResizeTextarea(input);
        syncExpandBtnVisibility();
        refreshCharMeta();
        syncT3SendState();
        onInputChange?.();
        return;
      }
    }

    // 6. Send shortcuts
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      await handleSubmit();
      return;
    }
    if (enterToSend && ev.key === "Enter" && !ev.shiftKey) {
      if (isMobileTouchDevice()) return;
      ev.preventDefault();
      await handleSubmit();
    }
  });

  refreshAttachments();
  refreshCharMeta();
  syncExpandBtnVisibility();
  window.WorkbenchSelectionComment?.syncComposerComments?.(box, draftKey);
  syncT3SendState();

  return {
    closePopovers: closeAllPopovers,
    refreshAttachments,
    syncExpandBtnVisibility,
    syncSendState: syncT3SendState,
    syncModelSettings,
    stopVoice: () => voiceCtrl?.stop?.(),
    cancelVoiceRefine: () => voiceCtrl?.cancelRefine?.(),
    syncVoiceUi: () => voiceCtrl?._syncUi?.(),
    handleSubmit,
  };
}

// ==================== Wave 2 Governance, Checkpoints, Fork, Export & Mermaid Helpers ====================

function hydrateMermaidInContainer(rootEl) {
  if (!rootEl || typeof window.WorkbenchMermaidLite?.hydrateContainer !== "function") return 0;
  try {
    return window.WorkbenchMermaidLite.hydrateContainer(rootEl);
  } catch {
    return 0;
  }
}

function resolveChatPermissionMode(chat) {
  const raw = String(chat?.permissionMode || "").trim().toLowerCase();
  if (raw === "readonly" || raw === "safe_auto" || raw === "full_auto") return raw;
  const ws = resolveChatWorkspace(chat);
  const wsPerm = String(ws?.defaultPermissionMode || "").trim().toLowerCase();
  if (wsPerm === "readonly" || wsPerm === "safe_auto" || wsPerm === "full_auto") return wsPerm;
  return "safe_auto";
}

function resolveChatCompactingState(chat) {
  const cid = String(chat?.id || "").trim();
  const localManual = Boolean(cid && state.compactingChats?.has?.(cid));
  const members = Array.isArray(chat?.members) ? chat.members : [];
  const compactingMember =
    members.find((m) => m?.runtime?.compacting && m?.runtime?.compactingMode === "auto") ||
    members.find((m) => m?.runtime?.compacting) ||
    null;
  const backendCompacting = Boolean(chat?.compacting || chat?.usage?.compacting || compactingMember);
  const rawMode = String(
    compactingMember?.runtime?.compactingMode ||
      chat?.compactingMode ||
      chat?.usage?.compactingMode ||
      "",
  )
    .trim()
    .toLowerCase();
  const compacting = localManual || backendCompacting;
  const mode = compacting ? (rawMode === "auto" ? "auto" : "manual") : "";
  return {
    compacting,
    mode,
    memberId: String(compactingMember?.id || chat?.usage?.compactingMemberId || ""),
    memberLabel: String(compactingMember?.label || chat?.usage?.compactingMemberLabel || ""),
  };
}

function extractChatUsageSnapshot(chat) {
  if (!chat || typeof chat !== "object") return null;
  const members = Array.isArray(chat.members) ? chat.members : [];
  const hasPositiveUsage = (u) =>
    Boolean(u && typeof u === "object" && Number(u.totalTokens || u.inputTokens || u.contextTokens || 0) > 0);
  const isReliableUsage = (u) => {
    if (!u || typeof u !== "object") return false;
    if (u.contextUsageReliable === false) return false;
    const ctx = Number(u.contextTokens || 0);
    const max = Number(u.contextWindowMax || 0);
    if (max > 0 && ctx > max * 1.5) return false;
    return true;
  };
  const pickBetterUsage = (prev, next, reliable) => {
    if (!prev) return next;
    if (reliable) {
      const prevPct = Number(prev.contextUsagePct || 0);
      const nextPct = Number(next.contextUsagePct || 0);
      if (nextPct !== prevPct) return nextPct > prevPct ? next : prev;
      return Number(next.contextTokens || next.totalTokens || 0) >= Number(prev.contextTokens || prev.totalTokens || 0)
        ? next
        : prev;
    }
    return Number(next.totalTokens || next.contextTokens || 0) >= Number(prev.totalTokens || prev.contextTokens || 0)
      ? next
      : prev;
  };

  // Prefer live member.runtime.usage (pushed incrementally via member_progress) over stale chat.usage
  let liveBusyReliable = null;
  let liveBusyFallback = null;
  let liveIdleReliable = null;
  let liveIdleFallback = null;
  for (const m of members) {
    const rtUsage = m?.runtime?.usage;
    if (!hasPositiveUsage(rtUsage)) continue;
    const isBusy = Boolean(m?.runtime?.busy || m?.runtime?.inTurn);
    const reliable = isReliableUsage(rtUsage);
    if (isBusy) {
      if (reliable) liveBusyReliable = pickBetterUsage(liveBusyReliable, rtUsage, true);
      else liveBusyFallback = pickBetterUsage(liveBusyFallback, rtUsage, false);
    } else {
      if (reliable) liveIdleReliable = pickBetterUsage(liveIdleReliable, rtUsage, true);
      else liveIdleFallback = pickBetterUsage(liveIdleFallback, rtUsage, false);
    }
  }

  const chatUsageValid = hasPositiveUsage(chat.usage);
  const bestBusyRuntime = liveBusyReliable || liveBusyFallback;
  const bestIdleRuntime = liveIdleReliable || liveIdleFallback;

  if (bestBusyRuntime) {
    return chatUsageValid ? { ...chat.usage, ...bestBusyRuntime } : bestBusyRuntime;
  }
  if (bestIdleRuntime) {
    if (!chatUsageValid) return bestIdleRuntime;
    const chatReliable = isReliableUsage(chat.usage);
    const rtReliable = isReliableUsage(bestIdleRuntime);
    const rtUpdatedAt = Number(bestIdleRuntime.updatedAt || bestIdleRuntime.ts || 0);
    const chatUpdatedAt = Number(chat.usage.updatedAt || chat.usage.ts || 0);
    const rtNewerOrHigher =
      (rtReliable && !chatReliable) ||
      (rtUpdatedAt > 0 && rtUpdatedAt > chatUpdatedAt) ||
      Number(bestIdleRuntime.contextTokens || 0) > Number(chat.usage.contextTokens || 0) ||
      Number(bestIdleRuntime.totalTokens || 0) > Number(chat.usage.totalTokens || 0) ||
      Number(bestIdleRuntime.contextUsagePct || 0) > Number(chat.usage.contextUsagePct || 0);
    if (rtNewerOrHigher) {
      return { ...chat.usage, ...bestIdleRuntime };
    }
  }

  if (chatUsageValid) {
    return chat.usage;
  }

  let bestReliable = null;
  let bestFallback = null;
  for (const m of members) {
    const u = m?.runtime?.usage || m?.lastUsage || m?.usage;
    if (hasPositiveUsage(u)) {
      if (isReliableUsage(u)) {
        bestReliable = pickBetterUsage(bestReliable, u, true);
      } else {
        bestFallback = pickBetterUsage(bestFallback, u, false);
      }
    }
  }
  if (bestReliable || bestFallback) return bestReliable || bestFallback;
  const tl = Array.isArray(chat.timeline) ? chat.timeline : [];
  for (let i = tl.length - 1; i >= 0; i--) {
    const item = tl[i];
    const evType = item?.meta?.eventType;
    if (evType === "context_compacted" || evType === "member_context_reset") {
      break;
    }
    const u = item?.meta?.usage || item?.usage;
    if (u && typeof u === "object" && Number(u.totalTokens || u.inputTokens || u.contextTokens || 0) > 0) {
      return u;
    }
  }
  const modMember = members.find((m) => m.role === "moderator") || members[0];
  const modelName = chat.usage?.model || modMember?.effectiveModel || modMember?.model || state.config?.agent?.model || "";
  const modelMeta = describeActiveModel(modelName, modMember?.effort || "", modMember?.provider || "agy");
  const isGemini = /gemini|orchestrator/i.test(modelName);
  const isGpt = /gpt|codex|^o[134]\b/i.test(modelName);
  return {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    thinkingTokens: 0,
    totalTokens: 0,
    contextTokens: 0,
    contextWindowMax:
      Number(chat.usage?.contextWindowMax || 0) ||
      modelMeta?.contextWindowMax ||
      (isGemini ? 1_000_000 : isGpt ? 272_000 : 200_000),
    contextUsagePct: 0,
    durationMs: 0,
    model: modelName,
  };
}

function syncPermissionDockForContainer(container, chat) {
  if (!container || !chat || typeof window.WorkbenchPermissionDock?.renderInto !== "function") return false;
  return Boolean(
    window.WorkbenchPermissionDock.renderInto(container, chat, {
      apiFetch: api,
      onDecided: ({ chatId, decision }) => {
        const label = decision === "deny" ? "已拒绝操作" : decision === "allow_session" ? "已允许并记住本会话同类规则" : "已仅本次放行";
        showToast(label);
        window.WorkbenchInboxPanel?.handleEvent?.({ type: "permission_decided", chatId });
      },
      refreshChat: (cid) => {
        if (cid) void ensureChatHydrated(cid, { force: true });
      },
    }),
  );
}

function syncContextMeterForContainer(container, chat) {
  if (!container || !chat || typeof window.WorkbenchContextMeter?.renderHtml !== "function") return;
  const host = container.querySelector("[data-context-meter-host]");
  if (!host) return;
  const usage = extractChatUsageSnapshot(chat);
  if (!usage) {
    if (host.innerHTML) host.innerHTML = "";
    if (host.dataset) host.dataset.ctxMeterSig = "";
    return;
  }
  const compactState = resolveChatCompactingState(chat);
  const compactLoading = compactState.compacting;
  const compactMode = compactState.mode;
  const reliableFlag = usage.contextUsageReliable === false ? 0 : 1;
  const sig = `${chat.id}|${usage.contextUsagePct}|${usage.contextTokens}|${reliableFlag}|${usage.totalTokens}|${usage.inputTokens}|${usage.outputTokens}|${usage.cachedTokens}|${usage.thinkingTokens}|${usage.contextWindowMax}|${usage.model || ""}|${compactLoading ? 1 : 0}|${compactMode}`;
  if (host.dataset?.ctxMeterSig === sig && host.innerHTML) return;
  if (host.dataset) host.dataset.ctxMeterSig = sig;
  host.innerHTML = window.WorkbenchContextMeter.renderHtml(usage, {
    chatId: chat.id,
    memberId: compactState.memberId,
    compactLoading,
    compactMode,
    showCompactButton: "auto",
  });
  window.WorkbenchContextMeter.bindEvents(host, {
    onCompact: ({ chatId }) => {
      void triggerChatCompact(chatId || chat.id);
    },
  });
}

async function setChatPermissionMode(chatId, nextMode) {
  const cid = String(chatId || "").trim();
  const mode = String(nextMode || "").trim().toLowerCase();
  if (!cid || !["readonly", "safe_auto", "full_auto"].includes(mode)) return;
  try {
    const res = await api(`/api/chats/${encodeURIComponent(cid)}/permission-mode`, {
      method: "PUT",
      body: JSON.stringify({ mode }),
    });
    if (res?.chat) {
      upsertChatInState(res.chat);
    } else {
      const local = state.chats.find((c) => c.id === cid);
      if (local) {
        local.permissionMode = mode;
        renderWorkspace({ force: true });
      }
    }
    const meta = PERMISSION_MODE_OPTIONS.find((o) => o.value === mode);
    showToast(`权限模式已切换为「${meta ? meta.label : mode}」`);
  } catch (err) {
    showToast(`切换权限模式失败: ${err.message}`, true);
  }
}

async function triggerChatCompact(chatId) {
  const cid = String(chatId || "").trim();
  const localChat = state.chats.find((c) => c.id === cid);
  const compactState = resolveChatCompactingState(localChat);
  if (!cid || state.compactingChats.has(cid) || compactState.compacting) {
    if (compactState.compacting && !state.compactingChats.has(cid)) {
      showToast(compactState.mode === "auto" ? "当前正在自动压缩上下文，请稍候" : "当前正在压缩上下文，请稍候");
    }
    return;
  }
  state.compactingChats.add(cid);
  if (localChat) {
    syncContextMeterForContainer(document.getElementById("primaryPane"), localChat);
    if (state.splitView) syncContextMeterForContainer(document.getElementById("secondaryPane"), localChat);
  }
  try {
    const res = await api(`/api/chats/${encodeURIComponent(cid)}/compact`, {
      method: "POST",
      body: "{}",
    });
    state.compactingChats.delete(cid);
    if (res?.chat) upsertChatInState(res.chat);
    showToast(res?.summary || "已触发上下文压缩 (/compact)");
  } catch (err) {
    showToast(`压缩上下文失败: ${err.message}`, true);
  } finally {
    state.compactingChats.delete(cid);
    const updated = state.chats.find((c) => c.id === cid);
    if (updated) {
      syncContextMeterForContainer(document.getElementById("primaryPane"), updated);
      if (state.splitView) syncContextMeterForContainer(document.getElementById("secondaryPane"), updated);
    }
  }
}

async function forkCollabChatAtMessage(chatId, messageId = "") {
  const cid = String(chatId || "").trim();
  if (!cid) return;
  try {
    const res = await api(`/api/chats/${encodeURIComponent(cid)}/fork`, {
      method: "POST",
      body: JSON.stringify(messageId ? { messageId } : {}),
    });
    if (res?.chat) {
      upsertChatInState(res.chat);
      navigateTo({ kind: "chat", id: res.chat.id }, { force: true });
      showToast(`已分叉创建新对话「${res.chat.title || "分叉对话"}」`);
    } else {
      showToast("分叉对话成功");
    }
  } catch (err) {
    showToast(`分叉对话失败: ${err.message}`, true);
  }
}

function isRetryableFailedMemberItem(item, liveMember = null, chat = null) {
  if (!item || item.kind !== "member" || item.level !== "error") return false;
  if (chat?.status === "archived") return false;
  if (!liveMember) return false;
  if (liveMember.engine && liveMember.engine !== "agy") return false;
  if (liveMember.role === "mr_review" && liveMember.engine === "mr_gateway") return false;
  const sub = String(item.subtitle || "").trim();
  if (sub === "执行失败") return true;
  if (item.meta?.retry && typeof item.meta.retry === "object") return true;
  if (item.meta?.verification?.status === "failed") return true;
  return !sub;
}

function renderFailedMessageRetryBtnHtml(chat, item, sender, liveMember) {
  if (!isRetryableFailedMemberItem(item, liveMember, chat)) return "";
  const reqKey = `${chat.id}:${item.id}`;
  const isSubmitting = state.retryingMsgKeys.has(reqKey);
  const isBusy = Boolean(liveMember?.runtime?.busy || liveMember?.runtime?.inTurn);
  const disabled = isSubmitting || isBusy;
  const memberLabel = liveMember?.label || sender?.label || "该成员";
  const tip = isSubmitting
    ? "正在发起重试..."
    : isBusy
      ? `${memberLabel}正在执行中，请等待完成或中止后再重试`
      : `继续「${memberLabel}」的原对话重试执行`;
  const cls = [
    "gc-retry-btn",
    isSubmitting ? "is-submitting" : "",
    !isSubmitting && isBusy ? "is-member-busy" : "",
  ]
    .filter(Boolean)
    .join(" ");
  return `<button type="button" class="${cls}" data-retry-msg-id="${esc(item.id)}" data-retry-member-id="${esc(liveMember.id || sender?.memberId || "")}" title="${esc(tip)}" aria-label="${esc(`重试 ${memberLabel}`)}"${disabled ? " disabled" : ""}>${SVG.refresh}<span data-retry-btn-label>${isSubmitting ? "重试中" : "重试"}</span></button>`;
}

function syncFailedMessageRetryButtons(container, chat) {
  if (!container || !chat) return;
  const pane = container.querySelector(".gc-pane");
  if (pane && pane.getAttribute("data-chat-pane-id") !== chat.id) return;
  const memberById = new Map((chat.members || []).map((m) => [m.id, m]));
  const isArchived = chat.status === "archived";
  container.querySelectorAll("[data-retry-msg-id]").forEach((btn) => {
    const msgId = btn.getAttribute("data-retry-msg-id") || "";
    const mid = btn.getAttribute("data-retry-member-id") || "";
    const member = !isArchived && mid ? memberById.get(mid) : null;
    if (!member || (member.engine && member.engine !== "agy")) {
      btn.hidden = true;
      btn.classList.add("hidden");
      btn.disabled = true;
      return;
    }
    btn.hidden = false;
    btn.classList.remove("hidden");
    const reqKey = `${chat.id}:${msgId}`;
    const isSubmitting = state.retryingMsgKeys.has(reqKey);
    const isBusy = Boolean(member.runtime?.busy || member.runtime?.inTurn);
    btn.disabled = isSubmitting || isBusy;
    btn.classList.toggle("is-submitting", isSubmitting);
    btn.classList.toggle("is-member-busy", !isSubmitting && isBusy);
    const labelEl = btn.querySelector("[data-retry-btn-label]");
    if (labelEl) {
      labelEl.textContent = isSubmitting ? "重试中" : "重试";
    }
    const memberLabel = member.label || "该成员";
    btn.title = isSubmitting
      ? "正在发起重试..."
      : isBusy
        ? `${memberLabel}正在执行中，请等待完成或中止后再重试`
        : `继续「${memberLabel}」的原对话重试执行`;
  });
}

async function retryCollabFailedMessage(chatId, msgId) {
  const cid = String(chatId || "").trim();
  const mid = String(msgId || "").trim();
  if (!cid || !mid) return;
  const reqKey = `${cid}:${mid}`;
  if (state.retryingMsgKeys.has(reqKey)) return;

  const localChat = state.chats.find((c) => c.id === cid);
  const localMsg = (localChat?.timeline || []).find((ev) => ev && ev.id === mid);
  const localMember = localMsg?.sender?.memberId
    ? (localChat?.members || []).find((m) => m && m.id === localMsg.sender.memberId)
    : null;
  if (localMember && (localMember.runtime?.busy || localMember.runtime?.inTurn)) {
    showToast(`「${localMember.label || "该成员"}」正在执行中，请等待完成后再重试`, true);
    return;
  }

  const syncAllPanes = (targetChat) => {
    if (!targetChat) return;
    syncFailedMessageRetryButtons(document.getElementById("primaryPane"), targetChat);
    if (state.splitView) {
      syncFailedMessageRetryButtons(document.getElementById("secondaryPane"), targetChat);
    }
  };

  state.retryingMsgKeys.add(reqKey);
  syncAllPanes(localChat);
  try {
    const res = await api(`/api/chats/${encodeURIComponent(cid)}/messages/${encodeURIComponent(mid)}/retry`, {
      method: "POST",
      body: "{}",
    });
    if (res?.chat) upsertChatInState(res.chat);
    const who = res?.memberLabel || localMember?.label || "成员";
    showToast(
      res?.reusedConversationId
        ? `已继续「${who}」的原对话重试执行`
        : `已重新触发「${who}」继续执行`,
    );
  } catch (err) {
    showToast(err?.message || "重试执行失败", true);
  } finally {
    state.retryingMsgKeys.delete(reqKey);
    const updatedChat = state.chats.find((c) => c.id === cid);
    syncAllPanes(updatedChat);
  }
}

async function exportCollabChatReport(chatId, format = "md") {
  const cid = String(chatId || "").trim();
  if (!cid) return;
  const fmt = format === "html" ? "html" : "md";
  const url = `/api/chats/${encodeURIComponent(cid)}/export?format=${encodeURIComponent(fmt)}`;
  try {
    const res = await fetch(url, { credentials: "same-origin" });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(errText || `HTTP ${res.status}`);
    }
    const blob = await res.blob();
    const chat = state.chats.find((c) => c.id === cid);
    const safeTitle = String(chat?.title || cid)
      .replace(/[\\/:*?"<>|\s]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || cid;
    const filename = `${safeTitle}-report.${fmt === "html" ? "html" : "md"}`;
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = objUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    // Keep blob URL alive long enough for macOS WKDownload to read the payload without racing revokeObjectURL
    setTimeout(() => URL.revokeObjectURL(objUrl), 60000);
    const isNativeShell = Boolean(
      window.__WORKBENCH_NATIVE_DESKTOP__ && window.webkit?.messageHandlers?.nativeDesktop,
    );
    if (!isNativeShell) {
      showToast(`已导出 ${fmt.toUpperCase()} 复盘报告：${filename}`);
    }
  } catch (err) {
    showToast(`导出复盘报告失败: ${err.message}`, true);
  }
}

function findCheckpointForMessage(chat, messageId) {
  if (!chat || !messageId) return null;
  const tl = Array.isArray(chat.timeline) ? chat.timeline : [];
  const msg = tl.find((m) => m && m.id === messageId);
  const directId = msg?.checkpointId || msg?.meta?.checkpointId || "";
  const list =
    (Array.isArray(chat.checkpoints) && chat.checkpoints.length > 0
      ? chat.checkpoints
      : state.chatCheckpointsCache.get(chat.id)) || [];
  if (directId) {
    const exact = list.find((cp) => cp && cp.id === directId);
    return exact || { id: directId, messageId };
  }
  return list.find((cp) => cp && cp.messageId === messageId && cp.canRewind !== false) || null;
}

function renderRewindModalList() {
  const listEl = document.getElementById("rewindCheckpointList");
  if (!listEl) return;
  if (state.rewindLoading) {
    listEl.innerHTML = '<div class="empty-state">正在加载历史快照...</div>';
    return;
  }
  const items = Array.isArray(state.rewindCheckpoints) ? state.rewindCheckpoints : [];
  if (!items.length) {
    listEl.innerHTML = '<div class="empty-state">当前对话暂无可回滚的历史快照（执行 Git 仓库改码轮次后自动生成）</div>';
    return;
  }
  const highlightId = state.rewindModalHighlightId || "";
  listEl.innerHTML = items
    .map((cp) => {
      const isHighlight = Boolean(highlightId && cp.id === highlightId);
      const isBackup = cp.kind === "pre_rewind_backup";
      const canRewind = cp.canRewind !== false && cp.isGitRepo !== false;
      const shortSha = cp.headCommit ? String(cp.headCommit).slice(0, 7) : "";
      const timeTxt = cp.createdAt ? fmtDateTime(cp.createdAt) : "";
      return `
        <div class="rewind-cp-card${isHighlight ? " is-highlighted" : ""}${isBackup ? " is-backup" : ""}" data-rewind-row="${esc(cp.id)}">
          <div class="rewind-cp-main">
            <div class="rewind-cp-top">
              <span class="rewind-cp-summary">${esc(cp.summary || cp.id)}</span>
              ${isBackup ? '<span class="tag tag-amber">回滚前兜底</span>' : ""}
              ${isHighlight ? '<span class="tag tag-blue">当前选中</span>' : ""}
              ${!canRewind ? '<span class="tag">非 Git 目录</span>' : ""}
            </div>
            <div class="rewind-cp-meta">
              ${cp.memberLabel ? `<span>@${esc(cp.memberLabel)}</span>` : ""}
              ${cp.branch ? `<span class="mono">${esc(cp.branch)}</span>` : ""}
              ${shortSha ? `<span class="mono">${esc(shortSha)}</span>` : ""}
              ${Number(cp.changedFilesCount || 0) > 0 ? `<span>${Number(cp.changedFilesCount)} 变更文件</span>` : ""}
              ${timeTxt ? `<span>${esc(timeTxt)}</span>` : ""}
            </div>
          </div>
          <div class="rewind-cp-actions">
            <button type="button" class="btn btn-secondary btn-xs" data-exec-rewind-cp="${esc(cp.id)}" ${canRewind ? "" : "disabled"}>
              ${isBackup ? "撤销回滚" : "回滚到此快照"}
            </button>
          </div>
        </div>`;
    })
    .join("");

  listEl.querySelectorAll("[data-exec-rewind-cp]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cpId = btn.getAttribute("data-exec-rewind-cp") || "";
      if (cpId && state.rewindModalChatId) {
        void executeRewindCheckpoint(state.rewindModalChatId, cpId, btn);
      }
    });
  });
}

async function loadRewindCheckpoints(chatId) {
  const cid = String(chatId || "").trim();
  if (!cid) return;
  state.rewindLoading = true;
  renderRewindModalList();
  try {
    const res = await api(`/api/chats/${encodeURIComponent(cid)}/checkpoints`);
    const items = Array.isArray(res?.checkpoints) ? res.checkpoints : Array.isArray(res?.items) ? res.items : [];
    state.rewindCheckpoints = items;
    state.chatCheckpointsCache.set(cid, items);
  } catch (err) {
    state.rewindCheckpoints = [];
    showToast(`加载历史快照失败: ${err.message}`, true);
  } finally {
    state.rewindLoading = false;
    renderRewindModalList();
  }
}

function openRewindModal(chatId, highlightCheckpointId = "") {
  const cid = String(chatId || "").trim();
  if (!cid) return;
  state.rewindModalChatId = cid;
  state.rewindModalHighlightId = String(highlightCheckpointId || "").trim();
  const chat = state.chats.find((c) => c.id === cid);
  const titleEl = document.getElementById("rewindModalTitle");
  if (titleEl) {
    titleEl.textContent = chat?.title ? `回滚历史快照 · ${chat.title}` : "回滚历史快照 (/rewind)";
  }
  openModal("rewindModal");
  void loadRewindCheckpoints(cid);
}

function normalizeRewindScope(rawScope = "code") {
  const norm = String(rawScope || "").trim().toLowerCase();
  if (norm === "conversation" || norm === "chat") return "chat";
  if (norm === "both") return "both";
  return "code";
}

async function executeRewindCheckpoint(chatId, checkpointId, btnOrOpts = null) {
  const opts =
    btnOrOpts &&
    typeof btnOrOpts === "object" &&
    !("nodeType" in btnOrOpts) &&
    !("disabled" in btnOrOpts)
      ? btnOrOpts
      : { btnEl: btnOrOpts };
  const btnEl = opts.btnEl || null;
  const scope = normalizeRewindScope(opts.scope || "code");
  const confirmMsg =
    scope === "chat"
      ? "确认将对话历史回滚到该快照吗？"
      : scope === "both"
        ? "确认将工作区文件与对话历史同时回滚到该快照吗？\n系统会在回滚前自动保存一份兜底快照，可随时撤销本次回滚。"
        : "确认将工作区文件还原到该快照吗？\n系统会在回滚前自动保存一份兜底快照，可随时撤销本次回滚。";
  if (!confirm(confirmMsg)) {
    return;
  }
  if (btnEl) btnEl.disabled = true;
  try {
    const res = await api(`/api/chats/${encodeURIComponent(chatId)}/rewind`, {
      method: "POST",
      body: JSON.stringify({ checkpointId, scope }),
    });
    const backupCheckpointId =
      res?.backupCheckpointId || res?.backupCheckpoint?.id || res?.code?.backupCheckpointId || "";
    const scopeLabel =
      scope === "chat" ? "对话历史" : scope === "both" ? "工作区与对话历史" : "工作区文件";
    showToast(
      backupCheckpointId
        ? `已成功回滚${scopeLabel}（已生成兜底快照 ${backupCheckpointId}，可随时撤销）`
        : `已成功回滚${scopeLabel}`,
    );
    await loadRewindCheckpoints(chatId);
    if (res?.chat) upsertChatInState(res.chat);
  } catch (err) {
    showToast(`快照回滚失败: ${err.message}`, true);
  } finally {
    if (btnEl) btnEl.disabled = false;
  }
}

function renderCollabTimelineItemsHtml({
  chat,
  items,
  members,
  memberById,
  activeBusyMembers = [],
  streamMode = "focus",
  activeFilter = "",
  inRoleDrawer = false,
  flatMainStream = false,
  msgIdPrefix = "gc-msg-",
  lastOwnerMsgId = "",
  lastMemberMsgId = "",
  lastModeratorMsgId = "",
  initPrevTs = 0,
  initPrevSenderId = "",
  initPrevKind = "",
}) {
  const parts = [];
  let prevTs = initPrevTs;
  let prevSenderId = initPrevSenderId;
  let prevKind = initPrevKind;
  let busyIdx = 0;
  let pendingSysRun = [];
  const nextStepsApi = window.WorkbenchNextSteps;
  const nextStepRunningKey = state.chatNextStepRunning.get(chat.id) || "";
  const nextStepExecutedKeys = state.chatNextStepExecuted.get(chat.id) || null;

  const flushSystemRun = () => {
    if (!pendingSysRun.length) return;
    if (pendingSysRun.length === 1) {
      parts.push(renderSystemTimelineItemHtml(chat, pendingSysRun[0], memberById, { msgIdPrefix, flat: flatMainStream }));
    } else {
      parts.push(renderSystemGroupHtml(chat, pendingSysRun, memberById, { msgIdPrefix, flat: flatMainStream }));
    }
    pendingSysRun = [];
  };

  const pushLiveMemberSlot = (bm) => {
    flushSystemRun();
    const liveTs = bm.runtime?.startedAt || 0;
    if (liveTs && (!prevTs || liveTs - prevTs > 5 * 60 * 1000)) {
      parts.push(`<div class="gc-time-divider" data-live-slot-divider="${esc(bm.id)}"><span>${esc(fmtGroupDividerTime(liveTs))}</span></div>`);
    }
    parts.push(`<div class="gc-live-slot" data-live-member-slot="${esc(bm.id)}"></div>`);
    prevTs = liveTs || prevTs;
    prevSenderId = "";
    prevKind = "live";
  };

  for (const item of items) {
    const itemTs = item.ts || 0;
    while (
      busyIdx < activeBusyMembers.length &&
      (activeBusyMembers[busyIdx].runtime?.startedAt || Number.MAX_SAFE_INTEGER) < itemTs
    ) {
      pushLiveMemberSlot(activeBusyMembers[busyIdx++]);
    }

    if (item.ts && (!prevTs || item.ts - prevTs > 5 * 60 * 1000)) {
      flushSystemRun();
      parts.push(`<div class="gc-time-divider"><span>${esc(fmtGroupDividerTime(item.ts))}</span></div>`);
    }

    if (item.kind === "system") {
      pendingSysRun.push(item);
      prevTs = item.ts || prevTs;
      prevSenderId = "";
      prevKind = "system";
      continue;
    }

    flushSystemRun();

    if (item.kind === "owner") {
      const quoteHtml = item.replyTo
        ? `<button type="button" class="gc-quote-block owner-quote" data-scroll-msg="${esc(item.replyTo.id || "")}">
             <span class="gc-quote-author">${esc(item.replyTo.author || "消息")}</span>
             <span class="gc-quote-snippet">${esc(item.replyTo.snippet || "")}</span>
           </button>`
        : "";
      const auqResp = item.meta?.askUserQuestionResponse;
      const auqCardHtml =
        auqResp && typeof window.WorkbenchAskUserQuestion?.renderAnsweredCardHtml === "function"
          ? window.WorkbenchAskUserQuestion.renderAnsweredCardHtml(auqResp)
          : "";
      const snippet = String(item.text || auqResp?.title || "").replace(/\s+/g, " ").trim().slice(0, 140);
      const ownerTextHtml =
        !auqCardHtml && item.text
          ? flatMainStream
            ? `<div class="gc-owner-text">${renderOwnerGroupText(item.text, item.mentions, members)}</div>`
            : renderCollapsibleProseHtml({
                msgId: item.id,
                innerHtml: `<div class="gc-owner-text">${renderOwnerGroupText(item.text, item.mentions, members)}</div>`,
                defaultExpanded: item.id === lastOwnerMsgId,
                threshold: 360,
                clamp: 280,
              })
          : "";
      const ownerCp = typeof findCheckpointForMessage === "function" ? findCheckpointForMessage(chat, item.id) : null;
      if (flatMainStream) {
        parts.push(`
        <div class="gc-row gc-row-owner gc-row-flat" id="${esc(msgIdPrefix)}${esc(item.id)}" data-msg-id="${esc(item.id)}">
          <div class="gc-msg-col gc-msg-col-owner gc-msg-col-flat">
            <div class="gc-bubble gc-bubble-owner${auqCardHtml ? " gc-bubble-auq-response" : ""}">
              ${quoteHtml}
              ${item.mode === "plan" ? '<div class="t3-msg-mode-tag">Plan 模式</div>' : ""}
              ${renderMessageAttachmentsHtml(item.attachments)}
              ${auqCardHtml || ownerTextHtml}
            </div>
            <div class="gc-flat-meta-bar is-owner">
              <div class="gc-hover-actions">
                <button type="button" class="gc-act-btn" data-quote-id="${esc(item.id)}" data-quote-author="我" data-quote-role="owner" data-quote-sender-id="owner" data-quote-snippet="${esc(snippet)}" title="引用回复">${SVG.reply}<span>引用</span></button>
                <button type="button" class="gc-act-btn" data-fork-msg-id="${esc(item.id)}" title="从此轮分叉创建新对话">${SVG.fork}<span>分叉</span></button>
                ${ownerCp ? `<button type="button" class="gc-act-btn" data-rewind-cp-id="${esc(ownerCp.id)}" title="回滚代码到此轮快照">${SVG.rewind}<span>回滚到此轮</span></button>` : ""}
              </div>
              <span class="gc-msg-time" title="${esc(fmtTime(item.ts))}">${fmtTimeShort(item.ts)}</span>
              <button type="button" class="gc-msg-more-btn gc-flat-more-btn" data-toggle-msg-actions title="消息操作" aria-label="消息操作" aria-expanded="false">${SVG.moreHorizontal}</button>
            </div>
          </div>
        </div>`);
      } else {
        parts.push(`
        <div class="gc-row gc-row-owner" id="${esc(msgIdPrefix)}${esc(item.id)}" data-msg-id="${esc(item.id)}">
          <div class="gc-msg-col gc-msg-col-owner">
            <div class="gc-msg-head gc-msg-head-owner">
              <div class="gc-hover-actions">
                <button type="button" class="gc-act-btn" data-quote-id="${esc(item.id)}" data-quote-author="我" data-quote-role="owner" data-quote-sender-id="owner" data-quote-snippet="${esc(snippet)}" title="引用回复">${SVG.reply}<span>引用</span></button>
                <button type="button" class="gc-act-btn" data-fork-msg-id="${esc(item.id)}" title="从此轮分叉创建新对话">${SVG.fork}<span>分叉</span></button>
                ${ownerCp ? `<button type="button" class="gc-act-btn" data-rewind-cp-id="${esc(ownerCp.id)}" title="回滚代码到此轮快照">${SVG.rewind}<span>回滚到此轮</span></button>` : ""}
              </div>
              <button type="button" class="gc-msg-more-btn" data-toggle-msg-actions title="消息操作" aria-label="消息操作" aria-expanded="false">${SVG.moreHorizontal}</button>
              <span class="gc-msg-time" title="${esc(fmtTime(item.ts))}">${fmtTimeShort(item.ts)}</span>
            </div>
            <div class="gc-bubble gc-bubble-owner${auqCardHtml ? " gc-bubble-auq-response" : ""}">
              ${quoteHtml}
              ${item.mode === "plan" ? '<div class="t3-msg-mode-tag">Plan 模式</div>' : ""}
              ${renderMessageAttachmentsHtml(item.attachments)}
              ${auqCardHtml || ownerTextHtml}
            </div>
          </div>
          ${renderRoleAvatar("owner", { size: "md", label: "我" })}
        </div>`);
      }
      prevTs = item.ts || prevTs;
      prevSenderId = "owner";
      prevKind = "owner";
      continue;
    }

    // Role member bubble (moderator / dev / qa / mr_review / custom)
    const sender = item.sender || { memberId: "", role: "moderator", label: "主管理", roleTag: "主管理" };
    const role = sender.role || "moderator";
    const isModerator = role === "moderator";
    const liveMember = sender.memberId ? memberById.get(sender.memberId) : null;
    const isOnline = Boolean(liveMember);
    const isBusy = Boolean(liveMember?.runtime?.busy);
    const wlMeta = aggregateWorkLogMeta(item);

    const quoteHtml = item.replyTo
      ? `<button type="button" class="gc-quote-block" data-scroll-msg="${esc(item.replyTo.id || "")}">
           <span class="gc-quote-author">${esc(item.replyTo.author || "消息")}</span>
           <span class="gc-quote-snippet">${esc(item.replyTo.snippet || "")}</span>
         </button>`
      : "";

    const subtitleCls =
      item.level === "error"
        ? "tag-red"
        : item.level === "warn"
          ? "tag-amber"
          : item.level === "success"
            ? "tag-green"
            : "";
    const subtitleHtml = item.subtitle ? `<span class="tag ${subtitleCls}">${esc(item.subtitle)}</span>` : "";
    const retryBtnHtml = renderFailedMessageRetryBtnHtml(chat, item, sender, liveMember);
    const elapsedHtml = item.meta?.elapsedMs ? `<span class="gc-msg-meta-item">· ${fmtDuration(item.meta.elapsedMs)}</span>` : "";
    const snippet = String(item.text || "").replace(/\s+/g, " ").trim().slice(0, 140);

    const mentionBtn = isOnline
      ? `<button type="button" class="gc-act-btn" data-mention-id="${esc(sender.memberId)}" data-mention-label="${esc(sender.label)}" title="@${esc(sender.label)}">@他</button>`
      : "";
    const sendChannelBtn = getLinkedSession(chat)?.sessionId
      ? `<button type="button" class="gc-act-btn" data-prefill-channel="${esc(String(item.text || "").slice(0, 1500))}" title="将此消息回发到关联外部会话">回发通道</button>`
      : "";

    // Main chat only renders moderator; role drawer always renders full sub-role messages (no summary cards)
    const isLatestMessage = Boolean(lastMemberMsgId && item.id === lastMemberMsgId);
    const nextStepsHtml =
      nextStepsApi && typeof nextStepsApi.renderNextStepsHtml === "function"
        ? nextStepsApi.renderNextStepsHtml({
            chat,
            item,
            isLatestMessage,
            members,
            esc,
            runningKey: nextStepRunningKey,
            executedKeys: nextStepExecutedKeys,
            compact: false,
          })
        : "";

    const workLogHtml =
      Array.isArray(item.workLog) && item.workLog.length
        ? renderWorkLogGroup(item.workLog, {
            groupId: `chat:${chat.id}:${item.id}`,
            diffStats: wlMeta.diffStats,
            totalDurationMs: item.meta?.elapsedMs || 0,
            hideDuration: Boolean(item.meta?.elapsedMs),
            compactDefault: !state.expandTraces,
            flat: flatMainStream,
          })
        : "";

    const actionsHtml = renderMemberActionsHtml(chat, item, memberById, { flat: flatMainStream });

    const compactGrouped =
      prevKind === "member" &&
      prevSenderId &&
      prevSenderId === sender.memberId &&
      prevTs &&
      item.ts - prevTs < 3 * 60 * 1000 &&
      !item.subtitle &&
      !retryBtnHtml &&
      item.level !== "error" &&
      !item.replyTo;

    const senderSpecialty = sender.specialty || liveMember?.specialty || "";
    const senderInstIdx = liveMember ? getMemberInstanceBadge(liveMember, members) : "";
    const senderTip = liveMember ? getMemberTooltip(liveMember) : senderSpecialty;
    const showBadge = !compactGrouped && shouldShowRoleBadge(sender);

    const isFilteredFocusMember = Boolean(inRoleDrawer || (activeFilter && sender.memberId === activeFilter));
    const proseDefaultExpanded = (isModerator && item.id === lastModeratorMsgId) || (inRoleDrawer && isLatestMessage);
    const proseThreshold = isModerator && item.id === lastModeratorMsgId ? 760 : isFilteredFocusMember ? 440 : 410;
    const proseHtml = flatMainStream
      ? `<div class="prose">${renderSafeMarkdown(item.text)}</div>`
      : renderCollapsibleProseHtml({
          msgId: item.id,
          innerHtml: `<div class="prose">${renderSafeMarkdown(item.text)}</div>`,
          defaultExpanded: proseDefaultExpanded,
          threshold: proseThreshold,
          clamp: 360,
        });

    const rowRoleCls = isModerator ? "gc-row-moderator" : "gc-row-worker";
    const bubbleRoleCls = isModerator ? "gc-bubble-moderator" : "gc-bubble-worker";

    if (flatMainStream && isModerator) {
      const cp = typeof findCheckpointForMessage === "function" ? findCheckpointForMessage(chat, item.id) : null;
      const alertStripHtml =
        subtitleHtml || retryBtnHtml
          ? `<div class="gc-flat-alert-line">${subtitleHtml}${retryBtnHtml}</div>`
          : "";
      parts.push(`
      <article class="gc-row gc-row-member ${rowRoleCls} gc-row-flat ${item.level === "error" ? "gc-level-error" : ""}" id="${esc(msgIdPrefix)}${esc(item.id)}" data-msg-id="${esc(item.id)}" data-sender-member-id="${esc(sender.memberId || "")}" data-role="${esc(role)}">
        <div class="gc-msg-col gc-msg-col-flat">
          <div class="gc-bubble gc-bubble-member ${bubbleRoleCls} is-flat ${item.level === "error" ? "is-error" : ""} ${item.level === "warn" ? "is-warn" : ""}" data-role="${esc(role)}">
            ${alertStripHtml}
            ${quoteHtml}
            ${workLogHtml}
            ${actionsHtml}
            ${proseHtml}
          </div>
          ${nextStepsHtml}
          <div class="gc-flat-meta-bar is-moderator">
            <span class="gc-msg-time" title="${esc(fmtTime(item.ts))}">${fmtTimeShort(item.ts)}</span>
            ${elapsedHtml}
            ${renderDiffStatHtml(wlMeta.diffStats)}
            <div class="gc-hover-actions">
              <button type="button" class="gc-act-btn" data-quote-id="${esc(item.id)}" data-quote-author="${esc(sender.label)}" data-quote-role="${esc(role)}" data-quote-sender-id="${esc(sender.memberId)}" data-quote-snippet="${esc(snippet)}" title="引用回复">${SVG.reply}<span>引用</span></button>
              <button type="button" class="gc-act-btn" data-fork-msg-id="${esc(item.id)}" title="从此轮分叉创建新对话">${SVG.fork}<span>分叉</span></button>
              ${cp ? `<button type="button" class="gc-act-btn" data-rewind-cp-id="${esc(cp.id)}" title="回滚代码到此轮快照">${SVG.rewind}<span>回滚到此轮</span></button>` : ""}
              ${sendChannelBtn}
            </div>
            <button type="button" class="gc-msg-more-btn gc-flat-more-btn" data-toggle-msg-actions title="消息操作" aria-label="消息操作" aria-expanded="false">${SVG.moreHorizontal}</button>
          </div>
        </div>
      </article>`);
      prevTs = item.ts || prevTs;
      prevSenderId = sender.memberId || "";
      prevKind = "member";
      continue;
    }

    parts.push(`
      <article class="gc-row gc-row-member ${rowRoleCls} ${compactGrouped ? "gc-grouped" : ""} ${item.level === "error" ? "gc-level-error" : ""}" id="${esc(msgIdPrefix)}${esc(item.id)}" data-msg-id="${esc(item.id)}" data-sender-member-id="${esc(sender.memberId || "")}" data-role="${esc(role)}">
        ${
          compactGrouped
            ? '<div class="gc-avatar-spacer"></div>'
            : renderRoleAvatar(role, {
                size: "md",
                label: sender.label,
                busy: isBusy,
                clickable: isOnline,
                memberId: sender.memberId,
                instanceBadge: senderInstIdx,
                title: senderTip,
              })
        }
        <div class="gc-msg-col">
          <div class="gc-msg-head ${compactGrouped ? "is-compact" : ""}">
            ${
              compactGrouped
                ? ""
                : isOnline
                  ? `<button type="button" class="gc-sender-name clickable" data-mention-id="${esc(sender.memberId)}" data-mention-label="${esc(sender.label)}" title="${esc(senderTip || `点击 @${sender.label}`)}">${esc(sender.label)}</button>`
                  : `<span class="gc-sender-name" title="${esc(senderTip)}">${esc(sender.label)}</span>`
            }
            ${showBadge ? `<span class="gc-role-badge gc-role-${esc(role)}">${esc(sender.roleTag)}</span>` : ""}
            ${subtitleHtml}
            ${retryBtnHtml}
            <span class="gc-msg-time" title="${esc(fmtTime(item.ts))}">${fmtTimeShort(item.ts)}</span>
            ${elapsedHtml}
            ${renderDiffStatHtml(wlMeta.diffStats)}
            <div class="gc-hover-actions">
              ${mentionBtn}
              <button type="button" class="gc-act-btn" data-quote-id="${esc(item.id)}" data-quote-author="${esc(sender.label)}" data-quote-role="${esc(role)}" data-quote-sender-id="${esc(sender.memberId)}" data-quote-snippet="${esc(snippet)}" title="引用回复">${SVG.reply}<span>引用</span></button>
              <button type="button" class="gc-act-btn" data-fork-msg-id="${esc(item.id)}" title="从此轮分叉创建新对话">${SVG.fork}<span>分叉</span></button>
              ${(() => {
                const cp = typeof findCheckpointForMessage === "function" ? findCheckpointForMessage(chat, item.id) : null;
                return cp
                  ? `<button type="button" class="gc-act-btn" data-rewind-cp-id="${esc(cp.id)}" title="回滚代码到此轮快照">${SVG.rewind}<span>回滚到此轮</span></button>`
                  : "";
              })()}
              ${sendChannelBtn}
            </div>
            <button type="button" class="gc-msg-more-btn" data-toggle-msg-actions title="消息操作" aria-label="消息操作" aria-expanded="false">${SVG.moreHorizontal}</button>
          </div>
          <div class="gc-bubble gc-bubble-member ${bubbleRoleCls} ${item.level === "error" ? "is-error" : ""} ${item.level === "warn" ? "is-warn" : ""}" data-role="${esc(role)}">
            ${quoteHtml}
            ${workLogHtml}
            ${proseHtml}
            ${actionsHtml}
          </div>
          ${nextStepsHtml}
        </div>
      </article>`);

    prevTs = item.ts || prevTs;
    prevSenderId = sender.memberId || "";
    prevKind = "member";
  }
  flushSystemRun();
  while (busyIdx < activeBusyMembers.length) {
    pushLiveMemberSlot(activeBusyMembers[busyIdx++]);
  }
  return { html: parts.join(""), lastTs: prevTs, lastSenderId: prevSenderId, lastKind: prevKind };
}

function getChatPrimaryResourceCount(chat) {
  if (!chat || typeof chat !== "object") return 0;
  if (typeof window !== "undefined") {
    if (typeof window.WorkbenchPane?.getPrimaryResourceCount === "function") {
      const n = Number(window.WorkbenchPane.getPrimaryResourceCount(chat));
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }
    if (typeof window.AgentWorkbench?.getPrimaryResourceCount === "function") {
      const n = Number(window.AgentWorkbench.getPrimaryResourceCount(chat));
      return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    }
  }
  const list = Array.isArray(chat.resources) ? chat.resources : [];
  let count = 0;
  for (const r of list) {
    if (!r || typeof r !== "object" || r.hidden) continue;
    if (r.tier === "process" || r.meta?.tier === "process" || r.meta?.noiseTier === "process") continue;
    if (
      !r.pinned &&
      !r.manual &&
      (r.tier === "secondary" || r.meta?.tier === "secondary" || r.meta?.noiseTier === "secondary")
    ) {
      continue;
    }
    count += 1;
  }
  return count;
}

function syncChatWorkbenchBadgeInDom(chat) {
  if (!chat?.id || typeof document === "undefined") return;
  const resCount = getChatPrimaryResourceCount(chat);
  document.querySelectorAll("[data-toggle-workbench]").forEach((btn) => {
    const slot = btn.closest?.(".pane-slot");
    const slotChatId =
      slot?.id === "secondaryPane"
        ? state.secondaryView?.kind === "chat"
          ? state.secondaryView.id
          : ""
        : state.activeView?.kind === "chat"
          ? state.activeView.id
          : "";
    if (slotChatId !== chat.id) return;
    btn.setAttribute("aria-label", `工作台${resCount ? ` (${resCount})` : ""}`);
    let badge = btn.querySelector(".tb-wb-badge");
    if (resCount > 0) {
      if (!badge) {
        badge = document.createElement("span");
        badge.className = "tb-wb-badge";
        btn.appendChild(badge);
      }
      badge.textContent = String(resCount);
    } else if (badge) {
      badge.remove();
    }
  });
}

function renderCollabChatPane(container, chat, { slotName = "primary", isSecondary = false } = {}) {
  if (!chat) {
    if (typeof container?._gcProseResizeCleanup === "function") {
      container._gcProseResizeCleanup();
      container._gcProseResizeCleanup = null;
    }
    container._gcRenderMeta = null;
    if (state.liveRenderKeys) state.liveRenderKeys[slotName] = "";
    container.innerHTML = '<div class="empty-state" style="margin:auto">该协作对话不存在</div>';
    return;
  }

  const draftKey = `chat:${chat.id}`;
  const members = chat.members || [];
  const displayMembers = sortMembersForDisplay(members);
  const memberById = new Map(members.map((m) => [m.id, m]));
  const modMember = members.find((m) => m.role === "moderator") || members[0];
  const replyTo = state.chatReplyTo.get(chat.id) || null;
  const fullTimeline = chat.timeline || [];

  // Main chat strictly shows only owner <-> moderator conversation and global system events
  const mainFilterFn =
    typeof shouldShowInMainTimeline === "function"
      ? (ev) => shouldShowInMainTimeline(chat, ev)
      : (ev) => ev?.kind !== "member" || !ev.sender?.role || ev.sender.role === "moderator";
  const timeline = fullTimeline.filter(mainFilterFn);

  let lastModeratorMsgId = "";
  let lastMemberMsgId = "";
  let lastOwnerMsgId = "";
  for (let idx = timeline.length - 1; idx >= 0; idx--) {
    const ev = timeline[idx];
    if (!lastOwnerMsgId && ev.kind === "owner") lastOwnerMsgId = ev.id;
    if (!lastMemberMsgId && ev.kind === "member") lastMemberMsgId = ev.id;
    if (!lastModeratorMsgId && ev.kind === "member" && (!ev.sender?.role || ev.sender.role === "moderator")) {
      lastModeratorMsgId = ev.id;
    }
    if (lastOwnerMsgId && lastMemberMsgId && lastModeratorMsgId) break;
  }

  const activeBusyMembers = getSortedBusyMembers(chat, { onlyModerator: true, onlyActiveBubble: true }).filter(
    (m) => m && (!m.role || m.role === "moderator"),
  );

  const modProvider = normalizeCliProviderId(modMember?.provider || "agy");
  const modModel =
    modMember?.effectiveModel ||
    modMember?.model ||
    (modProvider === "agy" ? state.config?.agent?.model || getProviderDefaultModel("agy") : getProviderDefaultModel(modProvider));
  const modEffort = modMember?.effort || (modProvider !== "agy" ? getProviderDefaultEffort(modProvider, modModel) : "");
  const modMode = modMember?.mode || "auto";
  const chatWorkspace = resolveChatWorkspace(chat);
  const linkedSession = getLinkedSession(chat);
  const wbOpen = Boolean(window.AgentWorkbench?.isOpen?.(chat.id) && !state.splitView && !isSecondary);
  const ovPinned = Boolean(window.AgentWorkbench?.isOverviewPinned?.());
  const resCount =
    typeof getChatPrimaryResourceCount === "function"
      ? getChatPrimaryResourceCount(chat)
      : typeof window !== "undefined" && typeof window.WorkbenchPane?.getPrimaryResourceCount === "function"
        ? Number(window.WorkbenchPane.getPrimaryResourceCount(chat)) || 0
        : typeof window !== "undefined" && typeof window.AgentWorkbench?.getPrimaryResourceCount === "function"
          ? Number(window.AgentWorkbench.getPrimaryResourceCount(chat)) || 0
          : Array.isArray(chat.resources)
            ? chat.resources.filter(
                (r) =>
                  r &&
                  !r.hidden &&
                  r.tier !== "process" &&
                  r.meta?.tier !== "process" &&
                  r.meta?.noiseTier !== "process" &&
                  (r.pinned ||
                    r.manual ||
                    (r.tier !== "secondary" && r.meta?.tier !== "secondary" && r.meta?.noiseTier !== "secondary")),
              ).length
            : 0;

  const membersChromeSig = members
    .map(
      (m) =>
        `${m.id}:${m.role}:${m.label}:${m.specialty || ""}:${m.dynamic ? 1 : 0}:${m.instanceIndex || 0}:${m.provider || ""}:${m.effectiveModel || ""}:${m.effort || ""}:${m.mode || ""}:${m.effectiveCwd || ""}`,
    )
    .join(",");
  const chromeSig = [
    chat.id,
    chat.title,
    chat.status,
    chat.pinned ? 1 : 0,
    chat.workspaceId || "",
    chatWorkspace ? `${chatWorkspace.id}:${chatWorkspace.name}` : "",
    chat.defaultCwd || "",
    resolveChatPermissionMode(chat),
    linkedSession?.sessionId || "",
    linkedSession?.autoReplyOnComplete ? 1 : 0,
    Array.isArray(chat.injectedMemories) ? chat.injectedMemories.length : 0,
    isSecondary ? 1 : 0,
    state.splitView ? 1 : 0,
    state.expandTraces ? 1 : 0,
    state.forceExpandAllRows ? 1 : 0,
    replyTo?.id || "",
    computeChatRecoverySig(chat),
    wbOpen ? 1 : 0,
    ovPinned ? 1 : 0,
    resCount,
    modProvider,
    modModel,
    modEffort,
    modMode,
    membersChromeSig,
    getModelsCatalogRenderSig(),
  ].join("|");

  const computeTimelineItemMutSig = (item) =>
    item
      ? `${item.actions?.length || 0}:${Array.isArray(item.nextSteps) ? item.nextSteps.length : 0}:${String(item.text || "").length}:${Array.isArray(item.workLog) ? item.workLog.length : 0}:${item.level || ""}:${item.subtitle || ""}:${item.meta?.askUserQuestionResponse?.questionPromptId || ""}`
      : "";

  // Incremental tail-append fast path: avoid tearing down DOM / composer / IME when only new messages or busy flags changed
  const prevMeta = container._gcRenderMeta;
  const existingCol = prevMeta && prevMeta.chromeSig === chromeSig ? container.querySelector(".gc-column") : null;
  const existingLiveStream = existingCol ? existingCol.querySelector("[data-live-stream]") : null;
  if (
    prevMeta &&
    existingCol &&
    existingLiveStream &&
    prevMeta.timelineIds.length > 0 &&
    timeline.length >= prevMeta.timelineIds.length
  ) {
    let prefixMatch = true;
    for (let i = 0; i < prevMeta.timelineIds.length; i++) {
      if (timeline[i]?.id !== prevMeta.timelineIds[i]) {
        prefixMatch = false;
        break;
      }
    }
    const prevLastIdx = prevMeta.timelineIds.length - 1;
    const prevLastItem = timeline[prevLastIdx];
    const lastItemUnchanged = computeTimelineItemMutSig(prevLastItem) === prevMeta.lastItemSig;
    const safeBoundary = prevLastItem && prevLastItem.kind !== "system";
    if (prefixMatch && lastItemUnchanged && safeBoundary) {
      const scroller = container.querySelector("[data-timeline-scroll]");
      const wasAtBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
      const newItems = timeline.slice(prevMeta.timelineIds.length);
      const colWidth = Math.round(existingCol.getBoundingClientRect?.().width || 0);

      const removeLiveSlotAndDivider = (el) => {
        const mid = el.getAttribute("data-live-member-slot");
        if (mid) {
          const escMid = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(mid) : mid.replace(/["\\]/g, "\\$&");
          existingCol.querySelectorAll(`[data-live-slot-divider="${escMid}"]`).forEach((d) => d.remove());
        }
        el.remove();
      };

      if (newItems.length > 0) {
        // Remove empty trailing live slots and their dividers so new messages append cleanly before fresh live slots
        existingCol.querySelectorAll("[data-live-member-slot]").forEach((el) => {
          const mid = el.getAttribute("data-live-member-slot");
          if (!activeBusyMembers.some((m) => m.id === mid)) removeLiveSlotAndDivider(el);
        });
        const sliceRes = renderCollabTimelineItemsHtml({
          chat,
          items: newItems,
          members,
          memberById,
          activeBusyMembers: [],
          streamMode: "full",
          activeFilter: "",
          flatMainStream: true,
          lastOwnerMsgId,
          lastMemberMsgId,
          lastModeratorMsgId,
          initPrevTs: prevMeta.lastTs,
          initPrevSenderId: prevMeta.lastSenderId,
          initPrevKind: prevMeta.lastKind,
        });
        const tempHost = document.createElement("div");
        tempHost.innerHTML = sliceRes.html;
        const addedEls = [...tempHost.children];
        const frag = document.createDocumentFragment();
        for (const node of addedEls) frag.appendChild(node);
        existingCol.insertBefore(frag, existingLiveStream);

        const ctrl = state.chatComposerCtrls.get(chat.id);
        for (const node of addedEls) {
          bindWorkLogInteractions(node);
          bindImagePreviewClicks(node);
          bindChatRefClicks(node);
          bindWorkbenchChatLinks(node, chat.id);
          bindCollabMemberDrawer(node, chat, { onMention: ctrl?.insertMentionById || null });
          hydrateCollapsibleProse(node, chat.id, { colWidth });
          hydrateSystemPills(node, chat.id);
          hydrateMermaidInContainer(node);
        }

        prevMeta.timelineIds = timeline.map((ev) => ev.id);
        prevMeta.lastTs = sliceRes.lastTs;
        prevMeta.lastSenderId = sliceRes.lastSenderId;
        prevMeta.lastKind = sliceRes.lastKind;
        prevMeta.lastItemSig = computeTimelineItemMutSig(timeline[timeline.length - 1]);

        existingCol.querySelectorAll(".gc-next-steps[data-next-steps-msg]").forEach((groupEl) => {
          const isLatest = Boolean(lastMemberMsgId && groupEl.getAttribute("data-next-steps-msg") === lastMemberMsgId);
          groupEl.classList.toggle("is-latest", isLatest);
          groupEl.classList.toggle("is-history", !isLatest);
        });
      }
      syncNextStepButtonsInContainer(existingCol, chat.id);

      // Sync live slots for any newly started or stopped busy members
      const existingSlotIds = new Set();
      existingCol.querySelectorAll("[data-live-member-slot]").forEach((el) => {
        const mid = el.getAttribute("data-live-member-slot");
        if (!activeBusyMembers.some((m) => m.id === mid)) {
          removeLiveSlotAndDivider(el);
        } else {
          existingSlotIds.add(mid);
        }
      });
      for (const bm of activeBusyMembers) {
        if (!existingSlotIds.has(bm.id)) {
          const slotDiv = document.createElement("div");
          slotDiv.className = "gc-live-slot";
          slotDiv.setAttribute("data-live-member-slot", bm.id);
          existingCol.insertBefore(slotDiv, existingLiveStream);
        }
      }

      if (typeof syncTopbarMembersPill === "function") {
        syncTopbarMembersPill(container, chat);
      }

      syncExpandAllButton(container);
      state.liveRenderKeys[slotName] = "";
      updateLiveAreaForSlot(slotName, container, { kind: "chat", id: chat.id });
      window.WorkbenchAskUserQuestion?.syncHost?.(container, chat, {
        api,
        showToast,
        onChatUpdated: (updatedChat) => {
          if (updatedChat && updatedChat.id) upsertChatInState(updatedChat);
        },
      });
      if (scroller && wasAtBottom && !shouldSuppressTimelineAutoScroll(container, "chat", chat.id)) {
        if (typeof setTimelineScrollTopProgrammatic === "function") {
          setTimelineScrollTopProgrammatic(scroller, scroller.scrollHeight, { toBottom: true });
        } else {
          scroller.scrollTop = scroller.scrollHeight;
        }
      }
      syncAttachedBarVisibility(container, chat);
      if (scroller && wasAtBottom && !shouldSuppressTimelineAutoScroll(container, "chat", chat.id)) {
        if (typeof setTimelineScrollTopProgrammatic === "function") {
          setTimelineScrollTopProgrammatic(scroller, scroller.scrollHeight, { toBottom: true });
        } else {
          scroller.scrollTop = scroller.scrollHeight;
        }
      }
      if (typeof saveTimelineScrollState === "function") {
        saveTimelineScrollState(container, { slotName });
      }
      return;
    }
  }

  if (typeof container?._gcProseResizeCleanup === "function") {
    container._gcProseResizeCleanup();
    container._gcProseResizeCleanup = null;
  }
  window.WorkbenchVoiceInput?.stopIfInside?.(container);
  const snap = captureComposerState(container, { slotName });

  let streamHtml = "";
  let streamTailMeta = { lastTs: 0, lastSenderId: "", lastKind: "" };
  if (!timeline.length && !activeBusyMembers.length) {
    streamHtml = `
      <div class="editorial-empty gc-empty">
        <div class="gc-empty-avatars">
          ${displayMembers
            .slice(0, 5)
            .map((m) =>
              renderRoleAvatar(m.role, {
                size: "md",
                label: m.label,
                busy: Boolean(m.runtime?.busy),
                clickable: true,
                memberId: m.id,
                instanceBadge: getMemberInstanceBadge(m, members),
                title: getMemberTooltip(m),
              }),
            )
            .join("")}
        </div>
        <div>
          <h2>${esc(chat.title)}</h2>
          <p>直接发言默认由「主管理」统筹调度；点击右上角成员胶囊可随时查看子角色消息与运行动态，输入 <code>@</code> 可定向指派角色。</p>
        </div>
        <div class="gc-empty-members">
          ${displayMembers
            .map(
              (m) => `
            <button type="button" class="gc-empty-member-chip" data-mention-id="${esc(m.id)}" data-mention-label="${esc(m.label)}" title="${esc(getMemberTooltip(m))}">
              ${renderRoleAvatar(m.role, { size: "xs", label: m.label, busy: Boolean(m.runtime?.busy), instanceBadge: getMemberInstanceBadge(m, members) })}
              <span>@${esc(m.label)}</span>
              <span class="gc-empty-member-role">${esc(m.specialty || m.roleTag || m.role)}</span>
            </button>`,
            )
            .join("")}
          <button type="button" class="gc-empty-member-chip" data-open-invite-role>
            <span>+ 拉角色入群</span>
          </button>
        </div>
        <div class="prompt-suggestions">
          ${COLLAB_STARTERS.map(
            (s) => `
            <button type="button" class="prompt-suggestion" data-starter="${esc(s)}">
              <span>${esc(s)}</span>
              <span class="muted">${SVG.arrowRight}</span>
            </button>`,
          ).join("")}
        </div>
      </div>`;
  } else {
    const rendered = renderCollabTimelineItemsHtml({
      chat,
      items: timeline,
      members,
      memberById,
      activeBusyMembers,
      streamMode: "full",
      activeFilter: "",
      flatMainStream: true,
      lastOwnerMsgId,
      lastMemberMsgId,
      lastModeratorMsgId,
    });
    streamHtml = rendered.html;
    streamTailMeta = rendered;
  }

  const chatCwd = chat.defaultCwd || modMember?.effectiveCwd || "";
  const chatWsFolders = chatWorkspace ? getWorkspaceFolderEntries(chatWorkspace) : [];
  const busyCount = members.filter((m) => m.runtime?.busy || m.runtime?.inTurn).length;
  const interruptedCount = members.filter((m) => !(m.runtime?.busy || m.runtime?.inTurn) && m.status === "interrupted").length;
  const activeInterruptibleCount = members.filter(
    (m) => m.runtime?.busy || m.runtime?.inTurn || (m.runtime?.pendingCount || 0) > 0,
  ).length;
  const anyBusy = busyCount > 0;
  const anyQueued = members.some((m) => (m.runtime?.pendingCount || 0) > 0);
  const recoveryBannerHtml = renderChatRecoveryBannerHtml(chat);

  const stackedAvatars =
    displayMembers
      .slice(0, 3)
      .map((m) => renderRoleAvatar(m.role, { size: "xs", label: m.label, instanceBadge: getMemberInstanceBadge(m, members) }))
      .join("") +
    (displayMembers.length > 3 ? `<span class="gc-avatar-overflow">+${displayMembers.length - 3}</span>` : "");

  const replyBarHtml = replyTo
    ? `<div class="gc-reply-bar" data-reply-bar>
         <div class="gc-reply-bar-left">
           <span class="gc-reply-bar-icon">${SVG.reply}</span>
           <span class="gc-reply-bar-who">回复 ${esc(replyTo.author)}</span>
           <span class="gc-reply-bar-snippet" title="${esc(replyTo.snippet)}">${esc(replyTo.snippet)}</span>
         </div>
         <button type="button" class="icon-btn gc-reply-close" data-cancel-reply title="取消引用 (Esc)" aria-label="取消引用">${SVG.close}</button>
       </div>`
    : "";

  const resolveTargetComposerMember = (targetChat, text = "") => {
    const curMembers = targetChat?.members || [];
    const fallbackMod = curMembers.find((m) => m.role === "moderator") || curMembers[0] || null;
    const resolvedTargets = resolveOwnerTargetMembers(targetChat, text);
    const editableTarget = resolvedTargets.find((m) => m && m.engine !== "mr_gateway");
    return editableTarget || fallbackMod;
  };

  const getTargetComposerSettings = (member) => {
    const prov = normalizeCliProviderId(member?.provider || "agy");
    const mdl =
      member?.effectiveModel ||
      member?.model ||
      (prov === "agy" ? state.config?.agent?.model || getProviderDefaultModel("agy") : getProviderDefaultModel(prov));
    const eff = member?.effort || (prov !== "agy" ? getProviderDefaultEffort(prov, mdl) : "");
    const md = MODE_META[member?.mode] ? member.mode : "auto";
    return {
      member,
      provider: prov,
      model: mdl,
      effort: eff,
      mode: md,
      targetMemberLabel: member && member.role !== "moderator" ? member.label || "" : "",
    };
  };

  const draftVal = state.drafts.get(draftKey) || "";
  const initialComposerTarget = getTargetComposerSettings(resolveTargetComposerMember(chat, draftVal));
  const explicitTarget = computeExplicitTargetHint(chat, draftVal);
  const targetHintBarHtml = `
    <div class="gc-target-bar ${explicitTarget ? `gc-route-${esc(explicitTarget.mode)}${explicitTarget.hasBusyTarget ? " is-busy-target" : ""}` : "hidden"}" data-target-hint-bar>
      <span class="gc-target-bar-icon" aria-hidden="true">${SVG.at}</span>
      <span class="gc-target-bar-text" data-target-hint-text>${explicitTarget ? esc(explicitTarget.text) : ""}</span>
    </div>`;

  const activePermMode = resolveChatPermissionMode(chat);
  const governanceSubfooterHtml = `
    <div class="gc-governance-bar">
      <div class="gc-perm-switch" role="group" aria-label="权限治理模式">
        <span class="gc-perm-switch-icon" aria-hidden="true">${SVG.shield}</span>
        ${PERMISSION_MODE_OPTIONS.map(
          (opt) =>
            `<button type="button" class="gc-perm-seg${activePermMode === opt.value ? " active" : ""} is-${opt.value}" data-set-perm-mode="${opt.value}" title="${esc(opt.title)}" aria-pressed="${activePermMode === opt.value ? "true" : "false"}">${esc(opt.label)}</button>`,
        ).join("")}
      </div>
      <div class="gc-ctx-meter-host" data-context-meter-host></div>
    </div>`;

  const composerHtml = renderT3ComposerHtml({
    draftKey,
    containerClass: "gc-composer-container",
    placeholder: "发消息给主管理，输入 @ 点名/文件或 / 快捷命令",
    provider: initialComposerTarget.provider,
    model: initialComposerTarget.model,
    effort: initialComposerTarget.effort,
    mode: initialComposerTarget.mode,
    targetMemberLabel: initialComposerTarget.targetMemberLabel,
    cwd: "",
    cwdEditable: false,
    busy: anyBusy || anyQueued,
    allowStop: true,
    stopBtnTitle: activeInterruptibleCount >= 2 ? `管理或打断并行角色 (${activeInterruptibleCount} 人)` : "中止当前运行",
    showModelControls: true,
    allowAttachments: true,
    showMentionPopover: true,
    showAtButton: true,
    showRefChatButton: true,
    showAttachedBar: true,
    permissionDockHostHtml: '<div class="perm-dock-host hidden" data-permission-dock-host></div>',
    askQuestionHostHtml: '<div class="auq-dock-host hidden" data-ask-user-question-host></div>',
    replyBarHtml,
    targetHintBarHtml,
    subfooterLeftHtml: governanceSubfooterHtml,
    subfooterRightHint: "",
    sendBtnTitle: "发送 (Enter，Shift+Enter 换行)",
    sendBtnAttr: "data-send-chat",
  });

  const pillInfo =
    typeof buildTopbarMembersPillState === "function"
      ? buildTopbarMembersPillState(chat)
      : {
          totalCount: members.length,
          subBusyCount: members.filter((m) => m.role && m.role !== "moderator" && (m.runtime?.busy || m.runtime?.inTurn)).length,
          interruptedCount,
          unreadCount: 0,
          title: `查看角色消息与成员管理 (${members.length} 人${anyBusy ? `，${busyCount} 运行中` : interruptedCount > 0 ? `，${interruptedCount} 断点中断` : ""})`,
        };

  if (state.liveRenderKeys) {
    state.liveRenderKeys[slotName] = "";
  }
  container.innerHTML = `
    <div class="chat-pane gc-pane" data-chat-pane-id="${esc(chat.id)}">
      <header class="chat-topbar" data-window-drag-region>
        <div class="topbar-left">
          ${!isSecondary ? renderMobileNavBtnHtml() : ""}
          ${!isSecondary ? renderSidebarExpandBtnHtml() : ""}
          <button type="button" class="topbar-title btn-link" data-rename-chat title="${esc(chat.title)}（点击重命名）">${esc(chat.title)}</button>
          <button type="button" class="gc-topbar-members-pill${pillInfo.subBusyCount > 0 ? " has-sub-running" : ""}${pillInfo.unreadCount > 0 ? " has-sub-unread" : ""}" data-toggle-members title="${esc(pillInfo.title)}">
            <span class="gc-avatar-stack">${stackedAvatars}</span>
            <span class="gc-members-icon" aria-hidden="true">${SVG.users}</span>
            <span class="gc-member-count-text">${pillInfo.totalCount}人</span>
            <span class="status-dot is-running gc-topbar-busy-dot ${pillInfo.subBusyCount > 0 ? "" : "hidden"}" data-topbar-busy-dot></span>
            <span class="gc-topbar-running-count ${pillInfo.subBusyCount > 0 ? "" : "hidden"}" data-topbar-running-count>${pillInfo.subBusyCount > 0 ? `${pillInfo.subBusyCount}运行` : ""}</span>
            <span class="status-dot amber gc-topbar-interrupted-dot ${pillInfo.subBusyCount === 0 && pillInfo.interruptedCount > 0 ? "" : "hidden"}" data-topbar-interrupted-dot></span>
            <span class="gc-topbar-unread-dot ${pillInfo.unreadCount > 0 ? "" : "hidden"}" data-topbar-unread-dot aria-label="有未读角色消息"></span>
          </button>
          ${
            linkedSession?.sessionId
              ? `<button type="button" class="gc-linked-channel-pill" data-open-linked-channel title="分屏对照关联外部会话">${SVG.chat}<span>${esc(linkedSession.sessionTitle || linkedSession.sessionId)}</span></button>`
              : ""
          }
          ${
            Array.isArray(chat.injectedMemories) && chat.injectedMemories.length > 0
              ? `<button type="button" class="gc-memory-pill" data-open-injected-memories title="查看本对话已自动注入的长期记忆">
                   <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a7 7 0 0 1 7 7c0 2.4-1.2 4.5-3 5.7V17a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2v-2.3C6.2 13.5 5 11.4 5 9a7 7 0 0 1 7-7z"/></svg>
                   <span>${chat.injectedMemories.length} 记忆</span>
                 </button>`
              : ""
          }
          ${chat.status === "archived" ? '<span class="tag">已归档</span>' : ""}
        </div>
        <div class="topbar-actions">
          <button type="button" class="tb-btn tb-wb-btn hide-in-split ${wbOpen ? "active" : ""}" data-toggle-workbench title="展开或收起右侧资源工作台 (Review / Files / Browser / 资源)" aria-label="工作台${resCount ? ` (${resCount})` : ""}">
            ${window.AgentWorkbench?.SVG?.panel || SVG.layers}<span class="tb-wb-label">工作台</span>${resCount ? `<span class="tb-wb-badge">${resCount}</span>` : ""}
          </button>
          ${
            isSecondary
              ? `<button type="button" class="icon-btn" data-close-split title="关闭分屏">${SVG.close}</button>`
              : `<button type="button" class="tb-btn tb-split-btn ${state.splitView ? "active" : ""}" data-toggle-split title="${state.splitView ? "退出分屏" : "分屏对照任意两个对话"}" aria-label="${state.splitView ? "退出分屏" : "分屏"}" aria-pressed="${state.splitView ? "true" : "false"}">${SVG.split}</button>`
          }
          <div class="tb-more-wrap" data-topbar-more-wrap>
            <button type="button" class="tb-btn tb-more-trigger" data-topbar-more-btn aria-haspopup="menu" aria-expanded="false" title="更多操作">
              ${SVG.moreHorizontal}
            </button>
            <div class="tb-more-menu hidden" data-topbar-more-menu data-no-drag role="menu">
              <button type="button" class="tb-more-item" role="menuitem" data-open-invite-role title="按需拉入研发、测试、MR 评审或自定义角色">
                ${SVG.plus}<span>拉入角色</span>
              </button>
              <button type="button" class="tb-more-item ${chat.pinned ? "is-active" : ""}" role="menuitem" data-toggle-pin-chat ${chat.status === "archived" && !chat.pinned ? 'disabled aria-disabled="true" title="已归档对话暂不支持置顶，请先恢复对话"' : `title="${chat.pinned ? "取消对话置顶" : "在左侧列表中置顶此对话"}"`}>
                ${chat.pinned ? SVG.pinOff : SVG.pin}<span>${chat.pinned ? "取消置顶" : "置顶对话"}</span>
                ${chat.status === "archived" && !chat.pinned ? '<span class="tb-more-pill">已归档</span>' : ""}
              </button>
              <button type="button" class="tb-more-item" role="menuitem" data-move-chat-ws="${esc(chat.id)}" title="将当前对话归属到指定工作区或移出到未分组">
                ${SVG.folder}<span>移动到工作区…</span>
                <span class="tb-more-pill">${esc(chatWorkspace ? chatWorkspace.name : "未分组")}</span>
              </button>
              ${
                !isSecondary && !ovPinned && !wbOpen
                  ? `<button type="button" class="tb-more-item" role="menuitem" data-pin-overview title="恢复右上角固定概览卡片">
                       ${window.AgentWorkbench?.SVG?.pin || ""}<span>恢复概览卡片</span>
                     </button>`
                  : ""
              }
              <div class="tb-more-divider" role="separator"></div>
              <button type="button" class="tb-more-item" role="menuitem" data-open-send-channel title="将协作结果以纯文本发往外部通道会话">
                ${SVG.chat}<span>发送到外部通道</span>
              </button>
              ${
                linkedSession?.sessionId
                  ? `<label class="tb-more-check-item" title="开启后主管理收口完成时自动回发纯文本结果到关联外部会话">
                       <input type="checkbox" data-toggle-auto-reply-channel ${linkedSession.autoReplyOnComplete ? "checked" : ""} />
                       <span>收口自动回发</span>
                     </label>`
                  : ""
              }
              <button type="button" class="tb-more-item" role="menuitem" data-distill-memory title="从本对话增量提炼可复用工作流与避坑经验（按住 Shift 点击可全量重扫）">
                ${SVG.sparkles}<span>提炼长期经验</span>
              </button>
              <div class="tb-more-divider" role="separator"></div>
              <button type="button" class="tb-more-item" role="menuitem" data-open-terminal-tab title="在右侧工作台打开内置 PTY 终端 (/terminal)">
                ${SVG.terminal}<span>内置终端 (/terminal)</span>
              </button>
              <button type="button" class="tb-more-item" role="menuitem" data-open-rewind-modal title="查看并无侵入回滚工作区历史快照 (/rewind)">
                ${SVG.rewind}<span>快照回滚 (/rewind)</span>
              </button>
              <button type="button" class="tb-more-item" role="menuitem" data-export-chat-md title="下载 Markdown 格式复盘报告">
                ${SVG.download}<span>导出 Markdown 复盘</span>
              </button>
              <button type="button" class="tb-more-item" role="menuitem" data-export-chat-html title="下载独立 HTML 格式复盘报告">
                ${SVG.download}<span>导出 HTML 复盘</span>
              </button>
              <div class="tb-more-divider" role="separator"></div>
              <button type="button" class="tb-more-item" role="menuitem" data-toggle-archive-chat title="${chat.status === "archived" ? "恢复为活跃对话" : "归档协作对话并释放进程"}">
                ${SVG.archive}<span>${chat.status === "archived" ? "恢复对话" : "归档对话"}</span>
              </button>
              <button type="button" class="tb-more-item is-danger" role="menuitem" data-delete-chat title="删除协作对话">
                ${SVG.trash}<span>删除对话</span>
              </button>
            </div>
          </div>
        </div>
      </header>

      ${recoveryBannerHtml}

      <div class="gc-body">
        <div class="gc-chat-main">
          ${!isSecondary ? '<div class="wb-overview-host" data-wb-overview-host></div>' : ""}
          <div class="chat-scroll" data-timeline-scroll data-timeline-key="${esc(draftKey)}" data-timeline-ready="${!chat._summary && (timeline.length > 0 || activeBusyMembers.length > 0) ? "1" : "0"}" data-timeline-restored="0">
            <div class="chat-column gc-column gc-main-flat">
              ${streamHtml}
              <div class="live-stream-area hidden" data-live-stream></div>
            </div>
          </div>

          ${composerHtml}
        </div>
      </div>
    </div>`;

  container._gcRenderMeta = {
    chatId: chat.id,
    chromeSig,
    timelineIds: timeline.map((ev) => ev.id),
    lastTs: streamTailMeta.lastTs,
    lastSenderId: streamTailMeta.lastSenderId,
    lastKind: streamTailMeta.lastKind,
    lastItemSig: computeTimelineItemMutSig(timeline[timeline.length - 1]),
  };

  const initialColWidth = Math.round(container.querySelector(".gc-column")?.getBoundingClientRect?.().width || 0);
  bindWorkLogInteractions(container);
  bindChatRecoveryBanner(container, chat);
  bindImagePreviewClicks(container);
  bindChatRefClicks(container);
  bindWorkbenchChatLinks(container, chat.id);
  hydrateCollapsibleProse(container, chat.id, { colWidth: initialColWidth });
  hydrateSystemPills(container, chat.id);
  hydrateMermaidInContainer(container);
  observeCollabProseResize(container, chat.id);
  syncExpandAllButton(container);
  updateLiveAreaForSlot(slotName, container, { kind: "chat", id: chat.id }, { skipAutoScroll: true });
  restoreComposerState(container, snap, draftKey, {
    slotName,
    skipTimelineScroll: shouldSuppressTimelineAutoScroll(container, "chat", chat.id),
  });
  syncAttachedBarVisibility(container, chat);
  window.WorkbenchAskUserQuestion?.syncHost?.(container, chat, {
    api,
    showToast,
    onChatUpdated: (updatedChat) => {
      if (updatedChat && updatedChat.id) upsertChatInState(updatedChat);
    },
  });
  if (typeof syncPermissionDockForContainer === "function") {
    syncPermissionDockForContainer(container, chat);
  }
  if (typeof syncContextMeterForContainer === "function") {
    syncContextMeterForContainer(container, chat);
  }
  if (typeof reapplyPendingTimelineScroll === "function") {
    reapplyPendingTimelineScroll(container);
  }

  // Smart floating attached bar visibility on timeline scroll
  const timelineScroller = container.querySelector("[data-timeline-scroll]");
  if (timelineScroller) {
    let scrollRaf = 0;
    timelineScroller.addEventListener(
      "scroll",
      () => {
        if (!timelineScroller.isConnected || scrollRaf) return;
        scrollRaf = requestAnimationFrame(() => {
          scrollRaf = 0;
          if (!timelineScroller.isConnected) return;
          const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
          syncAttachedBarVisibility(container, latestChat);
        });
      },
      { passive: true },
    );
  }

  // Delegated timeline interactions (handles initial, lazy-hydrated, and incrementally appended rows)
  const closeOpenMsgActions = (exceptRow = null) => {
    container.querySelectorAll(".gc-row.actions-open").forEach((row) => {
      if (exceptRow && row === exceptRow) return;
      row.classList.remove("actions-open");
      row.querySelector("[data-toggle-msg-actions]")?.setAttribute("aria-expanded", "false");
    });
  };
  const toggleSystemPill = (pill) => {
    if (!pill || !pill.classList.contains("is-expandable")) return;
    const msgId = pill.getAttribute("data-sys-pill") || "";
    const nextExpanded = !pill.classList.contains("is-expanded");
    pill.classList.toggle("is-expanded", nextExpanded);
    pill.setAttribute("aria-expanded", nextExpanded ? "true" : "false");
    const textEl = pill.querySelector(".gc-system-text");
    if (textEl && pill.hasAttribute("data-sys-full")) {
      textEl.textContent = nextExpanded
        ? pill.getAttribute("data-sys-full") || ""
        : pill.getAttribute("data-sys-short") || "";
    }
    if (chat.id && msgId) {
      getChatStateMap(state.chatSystemPillExpandState, chat.id).set(msgId, nextExpanded);
    }
    if (!nextExpanded) {
      hydrateSystemPills(pill.parentElement || container, chat.id);
    }
  };

  timelineScroller?.addEventListener("click", (ev) => {
    const target = ev.target instanceof Element ? ev.target : null;
    if (!target) return;

    const nextStepBtn = target.closest("[data-next-step-exec]");
    if (nextStepBtn) {
      ev.preventDefault();
      ev.stopPropagation();
      void handleNextStepClick(nextStepBtn, ev);
      return;
    }

    const msgMoreBtn = target.closest("[data-toggle-msg-actions]");
    if (msgMoreBtn) {
      ev.stopPropagation();
      const row = msgMoreBtn.closest(".gc-row");
      if (!row) return;
      const willOpen = !row.classList.contains("actions-open");
      closeOpenMsgActions(row);
      row.classList.toggle("actions-open", willOpen);
      msgMoreBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
      return;
    }
    if (target.closest(".gc-hover-actions .gc-act-btn") || !target.closest("[data-toggle-msg-actions], .gc-hover-actions")) {
      closeOpenMsgActions();
    }

    const quoteBtn = target.closest("[data-quote-id]");
    if (quoteBtn) {
      state.chatReplyTo.set(chat.id, {
        id: quoteBtn.getAttribute("data-quote-id") || "",
        author: quoteBtn.getAttribute("data-quote-author") || "消息",
        senderRole: quoteBtn.getAttribute("data-quote-role") || "",
        senderMemberId: quoteBtn.getAttribute("data-quote-sender-id") || "",
        snippet: quoteBtn.getAttribute("data-quote-snippet") || "",
      });
      renderWorkspace({ force: true });
      setTimeout(() => container.querySelector("[data-composer-input]")?.focus(), 20);
      return;
    }

    const scrollMsgBtn = target.closest("[data-scroll-msg]");
    if (scrollMsgBtn) {
      const targetId = scrollMsgBtn.getAttribute("data-scroll-msg");
      const targetEl = targetId ? container.querySelector(`#gc-msg-${CSS.escape(targetId)}`) : null;
      if (!targetEl) {
        const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
        const hiddenMsg = targetId ? (latestChat.timeline || []).find((m) => m && m.id === targetId) : null;
        if (hiddenMsg && window.AgentWorkbench?.openRoleMessages) {
          let roleId = "";
          if (hiddenMsg.kind === "member" && hiddenMsg.sender?.memberId) roleId = hiddenMsg.sender.memberId;
          else if (hiddenMsg.kind === "owner") roleId = getOwnerMessageTargets(latestChat, hiddenMsg).subTargets[0]?.memberId || "";
          else if (hiddenMsg.kind === "system") roleId = classifySystemEventForSubRoles(latestChat, hiddenMsg).targetMemberIds[0] || "";
          window.AgentWorkbench.openRoleMessages(chat.id, roleId, { messageId: targetId });
          return;
        }
        showToast("原消息不在当前窗口内");
        return;
      }
      revealMessageElement(targetEl, chat.id);
      targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
      targetEl.classList.remove("gc-flash");
      void targetEl.offsetWidth;
      targetEl.classList.add("gc-flash");
      return;
    }

    const prefillChannelBtn = target.closest("[data-prefill-channel]");
    if (prefillChannelBtn) {
      openSendChannelModal(chat.id, prefillChannelBtn.getAttribute("data-prefill-channel") || "");
      return;
    }

    const retryBtn = target.closest("[data-retry-msg-id]");
    if (retryBtn) {
      ev.stopPropagation();
      if (!retryBtn.disabled) {
        const msgId = retryBtn.getAttribute("data-retry-msg-id") || "";
        void retryCollabFailedMessage(chat.id, msgId);
      }
      return;
    }

    const forkBtn = target.closest("[data-fork-msg-id]");
    if (forkBtn) {
      const msgId = forkBtn.getAttribute("data-fork-msg-id") || "";
      void forkCollabChatAtMessage(chat.id, msgId);
      return;
    }

    const rewindBtn = target.closest("[data-rewind-cp-id]");
    if (rewindBtn) {
      const cpId = rewindBtn.getAttribute("data-rewind-cp-id") || "";
      openRewindModal(chat.id, cpId);
      return;
    }

    const proseToggleBtn = target.closest("[data-toggle-prose]");
    if (proseToggleBtn) {
      const wrapEl = proseToggleBtn.closest(".gc-prose-wrap");
      if (!wrapEl) return;
      const nextExpanded = wrapEl.classList.contains("is-collapsed");
      setProseWrapExpanded(wrapEl, chat.id, nextExpanded, { persist: true });
      if (!nextExpanded) {
        const rowEl = wrapEl.closest(".gc-row");
        if (rowEl && timelineScroller && rowEl.getBoundingClientRect().top < timelineScroller.getBoundingClientRect().top) {
          rowEl.scrollIntoView({ block: "nearest" });
        }
      }
      syncExpandAllButton(container);
      return;
    }

    const sysGroupBtn = target.closest("[data-toggle-sys-group]");
    if (sysGroupBtn) {
      const groupEl = sysGroupBtn.closest(".gc-sys-group");
      if (!groupEl) return;
      const nextExpanded = !groupEl.classList.contains("is-expanded");
      setSysGroupExpanded(groupEl, chat.id, nextExpanded, { persist: true });
      syncExpandAllButton(container);
      return;
    }

    const sysPill = target.closest("[data-sys-pill]");
    if (sysPill) {
      toggleSystemPill(sysPill);
      return;
    }

    const workerTrigger = target.closest("[data-worker-card-trigger]");
    if (workerTrigger) {
      if (target.closest("a, button:not([data-worker-toggle-btn]), .diff-stat")) return;
      const cardEl = workerTrigger.closest(".gc-worker-card");
      if (!cardEl) return;
      const nextExpanded = !cardEl.classList.contains("is-expanded");
      setWorkerCardExpanded(cardEl, chat.id, nextExpanded, { persist: true });
      if (!nextExpanded) {
        const rect = cardEl.getBoundingClientRect();
        if (timelineScroller && rect.top < timelineScroller.getBoundingClientRect().top) {
          cardEl.scrollIntoView({ block: "nearest" });
        }
      }
      syncExpandAllButton(container);
    }
  });

  timelineScroller?.addEventListener("keydown", (ev) => {
    if (ev.key !== "Enter" && ev.key !== " ") return;
    const pill = ev.target instanceof Element ? ev.target.closest("[data-sys-pill]") : null;
    if (pill) {
      ev.preventDefault();
      toggleSystemPill(pill);
    }
  });

  // Topbar ··· menu

  const moreWrap = container.querySelector("[data-topbar-more-wrap]");
  const moreBtn = container.querySelector("[data-topbar-more-btn]");
  const moreMenu = container.querySelector("[data-topbar-more-menu]");
  if (moreWrap && moreBtn && moreMenu) {
    moreBtn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const willOpen = moreMenu.classList.contains("hidden");
      closeAllTopbarMoreMenus({ exceptWrap: moreWrap });
      moreMenu.classList.toggle("hidden", !willOpen);
      moreBtn.classList.toggle("active", willOpen);
      moreBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
    });
    moreMenu.querySelectorAll(".tb-more-item").forEach((itemBtn) => {
      itemBtn.addEventListener("click", () => closeAllTopbarMoreMenus());
    });
  }

  container.querySelectorAll("[data-move-chat-ws]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = btn.getAttribute("data-move-chat-ws") || chat.id;
      closeAllTopbarMoreMenus();
      openMoveChatWorkspaceModal(cid);
    });
  });

  const input = container.querySelector("[data-composer-input]");
  const popover = container.querySelector("[data-mention-popover]");
  const targetHintBar = container.querySelector("[data-target-hint-bar]");
  const targetHintText = container.querySelector("[data-target-hint-text]");
  const t3Box = container.querySelector("[data-t3-box]");

  const refreshRoutePreview = () => {
    if (!input) return;
    const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
    const hint = computeExplicitTargetHint(latestChat, input.value);
    if (targetHintBar && targetHintText) {
      if (hint) {
        targetHintText.textContent = hint.text;
        targetHintBar.className = `gc-target-bar gc-route-${hint.mode}${hint.hasBusyTarget ? " is-busy-target" : ""}`;
      } else {
        targetHintText.textContent = "";
        targetHintBar.className = "gc-target-bar hidden";
      }
    }
    if (t3Box) {
      const hasReply = Boolean(container.querySelector("[data-reply-bar]"));
      t3Box.classList.toggle("has-reply-bar", hasReply || Boolean(hint));
    }
    const targetSettings = getTargetComposerSettings(resolveTargetComposerMember(latestChat, input.value));
    t3Ctrl?.syncModelSettings?.(targetSettings);
    t3Ctrl?.syncSendState?.();
  };

  let t3Ctrl = null;
  const mentionCtrl = createChatMentionController({
    input,
    popover,
    draftKey,
    scopeKey: chat.id,
    getChat: () => state.chats.find((c) => c.id === chat.id) || chat,
    getCwd: () => (state.chats.find((c) => c.id === chat.id) || chat)?.defaultCwd || chatCwd || "",
    getMembers: () => (state.chats.find((c) => c.id === chat.id) || chat).members || members,
    excludeChatId: chat.id,
    getT3Ctrl: () => t3Ctrl,
    onAfterMemberSelect: refreshRoutePreview,
    onAfterChatRefSelect: refreshRoutePreview,
  });

  const closeMentionMenu = () => mentionCtrl.close();
  const selectMentionItem = (entry) => mentionCtrl.selectItem(entry);
  const syncMentionMenuFromInput = () => mentionCtrl.syncFromInput();

  const insertMentionById = (memberId, label) => {
    const member = memberById.get(memberId) || members.find((m) => m.label === label);
    if (!input || !member) return;
    if (input.value.includes(`@${member.label}`)) {
      if (!state.chatSelectedMentions.has(chat.id)) state.chatSelectedMentions.set(chat.id, new Map());
      state.chatSelectedMentions.get(chat.id).set(member.label, { memberId: member.id, role: member.role, label: member.label });
      refreshRoutePreview();
      input.focus();
      return;
    }
    closeMentionMenu();
    selectMentionItem({ kind: "member", member });
  };

  // Header & filter bindings
  container.querySelector("[data-rename-chat]")?.addEventListener("click", () => {
    void promptRenameCollabChat(chat.id);
  });

  container.querySelector("[data-toggle-pin-chat]")?.addEventListener("click", () => {
    void togglePinCollabChat(chat.id);
  });

  container.querySelectorAll("[data-toggle-members]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (window.AgentWorkbench) {
        window.AgentWorkbench.toggleForChat(chat.id, "members");
        return;
      }
      if (state.splitView) {
        state.splitView = false;
        state.groupMembersOpen = true;
      } else {
        state.groupMembersOpen = !state.groupMembersOpen;
      }
      renderSidebar();
      renderWorkspace({ force: true });
    });
  });

  container.querySelectorAll("[data-toggle-workbench]").forEach((btn) => {
    btn.addEventListener("click", () => {
      window.AgentWorkbench?.toggleForChat?.(chat.id);
    });
  });

  container.querySelectorAll("[data-pin-overview]").forEach((btn) => {
    btn.addEventListener("click", () => {
      window.AgentWorkbench?.setOverviewPinned?.(true);
    });
  });

  container.querySelector("[data-open-send-channel]")?.addEventListener("click", () => {
    const lastMemberMsg = [...fullTimeline].reverse().find((e) => e.kind === "member");
    openSendChannelModal(chat.id, lastMemberMsg?.text || "");
  });

  container.querySelector("[data-open-linked-channel]")?.addEventListener("click", () => {
    const ls = getLinkedSession(chat);
    if (!ls?.sessionId) return;
    openAutoReplySessionStub(ls.sessionId, ls.sessionTitle, ls.chatType, { navigate: false });
    openInSplitView({ kind: "autoreply", id: ls.sessionId });
  });

  container.querySelector("[data-toggle-auto-reply-channel]")?.addEventListener("change", async (ev) => {
    try {
      const res = await api(`/api/chats/${encodeURIComponent(chat.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ autoReplyOnComplete: ev.target.checked }),
      });
      if (res.chat) upsertChatInState(res.chat);
      showToast(ev.target.checked ? "已开启收口后自动回发外部会话" : "已关闭收口后自动回发外部会话");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  container.querySelector("[data-toggle-split]")?.addEventListener("click", () => toggleSplitView());
  container.querySelector("[data-close-split]")?.addEventListener("click", () => toggleSplitView(false));

  container.querySelector("[data-open-injected-memories]")?.addEventListener("click", () => {
    const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
    window.WorkbenchMemoryPanel?.openInjectedMemoriesModal?.(latestChat);
  });

  container.querySelector("[data-distill-memory]")?.addEventListener("click", (ev) => {
    void window.WorkbenchMemoryPanel?.distillChat?.(chat.id, {
      force: Boolean(ev.shiftKey),
      buttonEl: ev.currentTarget,
    });
  });

  container.querySelector("[data-open-terminal-tab]")?.addEventListener("click", () => {
    window.AgentWorkbench?.openTab?.(chat.id, { kind: "terminal", title: "终端" });
  });

  container.querySelector("[data-open-rewind-modal]")?.addEventListener("click", () => {
    openRewindModal(chat.id);
  });

  container.querySelector("[data-export-chat-md]")?.addEventListener("click", () => {
    void exportCollabChatReport(chat.id, "md");
  });

  container.querySelector("[data-export-chat-html]")?.addEventListener("click", () => {
    void exportCollabChatReport(chat.id, "html");
  });

  container.querySelectorAll("[data-set-perm-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const nextMode = btn.getAttribute("data-set-perm-mode") || "safe_auto";
      void setChatPermissionMode(chat.id, nextMode);
    });
  });

  container.querySelector("[data-toggle-archive-chat]")?.addEventListener("click", () => {
    void toggleArchiveCollabChat(chat.id);
  });

  container.querySelector("[data-delete-chat]")?.addEventListener("click", () => {
    void deleteCollabChat(chat.id);
  });

  // Cancel reply button (quote & scroll-msg clicks handled via timelineScroller event delegation)
  container.querySelector("[data-cancel-reply]")?.addEventListener("click", () => {
    state.chatReplyTo.delete(chat.id);
    renderWorkspace({ force: true });
  });

  // Member Drawer controls (also delegated to AgentWorkbench Members tab)
  bindCollabMemberDrawer(container, chat, { onMention: insertMentionById });

  const insertAtTrigger = () => {
    if (!input) return;
    const val = input.value;
    const cursor = input.selectionStart ?? val.length;
    const prefix = val.slice(0, cursor);
    const needSpace = prefix.length > 0 && !/\s$/.test(prefix);
    const ins = `${needSpace ? " " : ""}@`;
    input.value = prefix + ins + val.slice(cursor);
    const nextPos = prefix.length + ins.length;
    state.drafts.set(draftKey, input.value);
    autoResizeTextarea(input);
    t3Ctrl?.syncExpandBtnVisibility?.();
    input.focus();
    try {
      input.setSelectionRange(nextPos, nextPos);
    } catch {}
    syncMentionMenuFromInput();
  };

  const updateChatOrModSettings = async (patch) => {
    try {
      if ("cwd" in patch) {
        const res = await api(`/api/chats/${encodeURIComponent(chat.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ defaultCwd: patch.cwd }),
        });
        if (res.chat) upsertChatInState(res.chat);
        showToast(`默认工作目录已更新为 ${patch.cwd}`);
        return;
      }
      const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
      const targetMember = resolveTargetComposerMember(latestChat, input?.value || "");
      if (targetMember) {
        const res = await api(`/api/chats/${encodeURIComponent(chat.id)}/members/${encodeURIComponent(targetMember.id)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        });
        if (res.chat) upsertChatInState(res.chat);
        const who = targetMember.label || "主管理";
        if ("mode" in patch) {
          showToast(`${who} 已切换为 ${(MODE_META[patch.mode] || MODE_META.auto).label} 模式`);
        } else if ("model" in patch || "provider" in patch) {
          const nextProv = normalizeCliProviderId(patch.provider || targetMember.provider || "agy");
          const nextModel = patch.model || targetMember.effectiveModel || targetMember.model || "";
          const nextEff = "effort" in patch ? patch.effort : targetMember.effort || "";
          showToast(`${who} 模型已切换为 ${formatProviderModelDisplay(nextProv, nextModel, nextEff)}`);
        } else if ("effort" in patch) {
          const effName = EFFORT_LABELS[String(patch.effort || "").toLowerCase()] || patch.effort || "默认";
          showToast(`${who} 推理深度已切换为 ${effName}`);
        }
      }
    } catch (err) {
      showToast(`更新设置失败: ${err.message}`, true);
    }
  };

  const sendMessage = async (
    overrideText = "",
    {
      overrideMentions = null,
      scrollToBottomOnSend = false,
      onSuccess = null,
      onError = null,
      onCancel = null,
    } = {},
  ) => {
    const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
    const rawText = (overrideText || input?.value || "").trim();
    const attachmentsToSend = overrideText ? [] : [...getDraftAttachments(draftKey)];
    const scApi = window.WorkbenchSelectionComment;
    const hasComments = !overrideText && Boolean(scApi?.hasDraftComments?.(draftKey));
    if (!rawText && attachmentsToSend.length === 0 && !hasComments) {
      onCancel?.();
      return;
    }

    const previewComments =
      hasComments && typeof scApi?.getDraftComments === "function" ? scApi.getDraftComments(draftKey) : [];
    const previewText =
      hasComments && typeof scApi?.formatCommentsForMessage === "function"
        ? scApi.formatCommentsForMessage(previewComments, rawText)
        : rawText;

    const mentionsToSend = Array.isArray(overrideMentions)
      ? overrideMentions
      : overrideText
        ? []
        : collectChatMentionsFromInput(latestChat, rawText);
    const replyToToSend = overrideText ? null : state.chatReplyTo.get(chat.id) || null;

    const dispatchNow = async ({ interrupt = false, clearQueue = false } = {}) => {
      const btn = container.querySelector("[data-send-chat]");
      if (btn) {
        if (btn.dataset) btn.dataset.sending = "1";
        btn.disabled = true;
      }
      const hadComments = !overrideText && Boolean(scApi?.hasDraftComments?.(draftKey));
      const prevComments =
        hadComments && typeof scApi?.getDraftComments === "function" ? scApi.getDraftComments(draftKey) : [];
      const finalText =
        hadComments && typeof scApi?.consumeDraftCommentsForSend === "function"
          ? scApi.consumeDraftCommentsForSend(draftKey, rawText)
          : rawText;
      if (!finalText && attachmentsToSend.length === 0) {
        if (btn) {
          if (btn.dataset) delete btn.dataset.sending;
        }
        t3Ctrl?.syncSendState?.();
        syncComposerSendStateForDraft(draftKey);
        onCancel?.();
        return;
      }
      try {
        closeMentionMenu();
        if (!overrideText && input) {
          t3Ctrl?.cancelVoiceRefine?.();
          input.value = "";
          state.drafts.set(draftKey, "");
          setDraftAttachments(draftKey, []);
          state.chatSelectedMentions.delete(chat.id);
          state.chatReplyTo.delete(chat.id);
          autoResizeTextarea(input);
          refreshRoutePreview();
          t3Ctrl?.refreshAttachments();
          t3Ctrl?.syncExpandBtnVisibility?.();
          t3Ctrl?.syncVoiceUi?.();
        }
        const activeSendTarget =
          mentionsToSend.length > 0
            ? (latestChat.members || []).find((m) => m.id === mentionsToSend[0].memberId) ||
              resolveTargetComposerMember(latestChat, finalText)
            : resolveTargetComposerMember(latestChat, finalText);
        const res = await api(`/api/chats/${encodeURIComponent(chat.id)}/messages`, {
          method: "POST",
          body: JSON.stringify({
            text: finalText,
            interrupt: Boolean(interrupt),
            clearQueue: Boolean(clearQueue),
            mentions: mentionsToSend,
            replyTo: replyToToSend,
            attachments: attachmentsToSend.map(({ localText, ...rest }) => rest),
            mode: getTargetComposerSettings(activeSendTarget).mode,
            async: true,
          }),
        });
        onSuccess?.(res);
        if (res.chat) upsertChatInState(res.chat);
        const subMentionTarget = mentionsToSend.find((ref) => {
          const live = (res.chat?.members || latestChat.members || []).find((m) => m.id === ref.memberId);
          const role = String(live?.role || ref.role || "").trim();
          return role && role !== "moderator";
        });
        if (!isSecondary && subMentionTarget?.memberId && window.AgentWorkbench?.openRoleMessages) {
          window.AgentWorkbench.openRoleMessages(chat.id, subMentionTarget.memberId);
        }
        if (scrollToBottomOnSend) {
          const activeScroller = container.querySelector("[data-timeline-scroll]");
          if (activeScroller) {
            if (typeof setTimelineScrollTopProgrammatic === "function") {
              setTimelineScrollTopProgrammatic(activeScroller, activeScroller.scrollHeight, { toBottom: true });
            } else {
              activeScroller.scrollTop = activeScroller.scrollHeight;
            }
          }
        }
      } catch (err) {
        if (!overrideText) {
          if (input) input.value = rawText;
          state.drafts.set(draftKey, rawText);
          setDraftAttachments(draftKey, attachmentsToSend);
          if (replyToToSend) state.chatReplyTo.set(chat.id, replyToToSend);
          if (prevComments.length > 0) {
            scApi?.setDraftComments?.(draftKey, prevComments);
            scApi?.syncComposerComments?.(container, draftKey, { force: true });
          }
          if (input) {
            autoResizeTextarea(input);
            refreshRoutePreview();
            t3Ctrl?.refreshAttachments();
            t3Ctrl?.syncExpandBtnVisibility?.();
            t3Ctrl?.syncVoiceUi?.();
          }
        }
        onError?.(err);
        showToast(`发送失败: ${err.message}`, true);
      } finally {
        if (btn?.dataset) delete btn.dataset.sending;
        t3Ctrl?.syncSendState?.();
        syncComposerSendStateForDraft(draftKey);
      }
    };

    // Never silently default to queuing when a target AI member is currently running:
    // require explicit sender confirmation (direct interrupt vs queue)
    const targetMembers =
      Array.isArray(overrideMentions) && overrideMentions.length > 0
        ? overrideMentions
            .map((ref) => (latestChat.members || []).find((m) => m.id === ref.memberId))
            .filter(Boolean)
        : resolveOwnerTargetMembers(latestChat, rawText, replyToToSend);
    const busyTargets = targetMembers.filter(
      (m) => m.engine !== "mr_gateway" && (m.runtime?.busy || m.runtime?.inTurn),
    );
    if (busyTargets.length > 0) {
      closeMentionMenu();
      const chatRefCount = attachmentsToSend.filter((a) => a && a.kind === "chat_ref").length;
      const otherAttCount = attachmentsToSend.length - chatRefCount;
      const attSummary =
        chatRefCount > 0 && otherAttCount > 0
          ? `[引用 ${chatRefCount} 个对话 · ${otherAttCount} 个附件]`
          : chatRefCount > 0
            ? `[引用 ${chatRefCount} 个对话]`
            : `[${attachmentsToSend.length} 个附件]`;
      openSendDeliveryModal({
        chat: latestChat,
        busyTargets,
        text: previewText || attSummary,
        onChoose: dispatchNow,
        onCancel,
      });
      return;
    }

    await dispatchNow({ interrupt: false, clearQueue: false });
  };

  const handleNextStepClick = async (btn, ev) => {
    const nsApi = window.WorkbenchNextSteps;
    if (!nsApi || typeof nsApi.readStepFromElement !== "function" || typeof nsApi.buildExecutionPayload !== "function") {
      return;
    }
    const step = nsApi.readStepFromElement(btn);
    if (!step) return;

    const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
    const payload = nsApi.buildExecutionPayload(step, { members: latestChat.members || [] });
    if (!payload?.text) return;

    if (ev?.shiftKey || ev?.altKey) {
      if (input) {
        input.value = payload.text;
        state.drafts.set(draftKey, payload.text);
        if (Array.isArray(payload.mentions) && payload.mentions.length > 0) {
          if (!state.chatSelectedMentions.has(chat.id)) {
            state.chatSelectedMentions.set(chat.id, new Map());
          }
          const mentionMap = state.chatSelectedMentions.get(chat.id);
          for (const m of payload.mentions) {
            if (m?.label && m?.memberId) {
              mentionMap.set(m.label, { memberId: m.memberId, role: m.role || "", label: m.label });
            }
          }
        }
        autoResizeTextarea(input);
        refreshRoutePreview();
        t3Ctrl?.syncExpandBtnVisibility?.();
        t3Ctrl?.syncSendState?.();
        input.focus();
        try {
          input.setSelectionRange(input.value.length, input.value.length);
        } catch {}
      }
      return;
    }

    const stepKey = step.stepKey || nsApi.makeStepKey(step.msgId, step.id);
    if (btn.disabled || state.chatNextStepRunning.get(chat.id) === stepKey) return;

    const clearRunning = () => {
      if (state.chatNextStepRunning.get(chat.id) === stepKey) {
        state.chatNextStepRunning.delete(chat.id);
      }
      syncNextStepButtonsForChat(chat.id, container);
    };

    state.chatNextStepRunning.set(chat.id, stepKey);
    syncNextStepButtonsForChat(chat.id, container);

    await sendMessage(payload.text, {
      overrideMentions: payload.mentions,
      scrollToBottomOnSend: true,
      onSuccess: () => {
        if (!state.chatNextStepExecuted.has(chat.id)) {
          state.chatNextStepExecuted.set(chat.id, new Set());
        }
        state.chatNextStepExecuted.get(chat.id).add(stepKey);
        clearRunning();
      },
      onError: () => {
        clearRunning();
      },
      onCancel: () => {
        clearRunning();
      },
    });
  };

  t3Ctrl = bindT3Composer(container, {
    draftKey,
    paneKind: "chat",
    chatId: chat.id,
    provider: initialComposerTarget.provider,
    model: initialComposerTarget.model,
    effort: initialComposerTarget.effort,
    mode: initialComposerTarget.mode,
    targetMemberLabel: initialComposerTarget.targetMemberLabel,
    cwd: chatCwd,
    activeWorkspace: chatWorkspace,
    allowAttachments: true,
    showAtOption: true,
    showRefChatOption: true,
    enterToSend: true,
    onSend: () => sendMessage(),
    onAbort: async () => {
      const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
      await triggerManualInterrupt(latestChat);
    },
    onUpdateSettings: updateChatOrModSettings,
    onInsertAt: insertAtTrigger,
    onOpenRefChatPicker: () => {
      closeMentionMenu();
      openChatRefPickerForDraft({ draftKey, excludeChatId: chat.id, container, t3Ctrl });
    },
    onSlashCommand: async (cmd, arg = "") => {
      if (cmd === "/ref") {
        closeMentionMenu();
        openChatRefPickerForDraft({ draftKey, excludeChatId: chat.id, container, t3Ctrl, initialQuery: arg });
        return;
      }
      if (cmd === "/plan") return await updateChatOrModSettings({ mode: "plan" });
      if (cmd === "/auto") return await updateChatOrModSettings({ mode: "auto" });
      if (cmd === "/invite") return openInviteRoleModal(chat.id);
      if (cmd === "/terminal") {
        window.AgentWorkbench?.openTab?.(chat.id, { kind: "terminal", title: "终端" });
        return;
      }
      if (cmd === "/compact") {
        await triggerChatCompact(chat.id);
        return;
      }
      if (cmd === "/rewind") {
        openRewindModal(chat.id);
        return;
      }
      if (cmd === "/fork") {
        const lastMsg = [...fullTimeline].reverse().find((e) => e && e.kind !== "system");
        await forkCollabChatAtMessage(chat.id, lastMsg?.id || "");
        return;
      }
      if (cmd === "/export") {
        const fmt = /^html$/i.test(arg.trim()) ? "html" : "md";
        await exportCollabChatReport(chat.id, fmt);
        return;
      }
      if (cmd === "/permissions") {
        const cleanArg = arg.trim().toLowerCase();
        const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
        const curMode = resolveChatPermissionMode(latestChat);
        const order = ["readonly", "safe_auto", "full_auto"];
        const nextMode = order.includes(cleanArg)
          ? cleanArg
          : order[(order.indexOf(curMode) + 1) % order.length];
        await setChatPermissionMode(chat.id, nextMode);
        return;
      }
      if (cmd === "/channel") {
        const lastMemberMsg = [...fullTimeline].reverse().find((e) => e.kind === "member");
        return openSendChannelModal(chat.id, lastMemberMsg?.text || "");
      }
      if (cmd === "/review") {
        window.AgentWorkbench?.openTab?.(chat.id, { kind: "review", title: "Review" });
        return;
      }
      if (cmd === "/files") {
        window.AgentWorkbench?.openTab?.(chat.id, { kind: "files", title: "Files" });
        return;
      }
      if (cmd === "/browser") {
        window.AgentWorkbench?.openTab?.(chat.id, { kind: "browser", title: "Browser" });
        return;
      }
      if (cmd === "/resources") {
        window.AgentWorkbench?.openTab?.(chat.id, { kind: "resources", title: "资源中心" });
        return;
      }
      if (cmd === "/members") {
        if (window.AgentWorkbench) {
          window.AgentWorkbench.toggleForChat(chat.id, "members");
          return;
        }
        state.groupMembersOpen = !state.groupMembersOpen;
        if (state.groupMembersOpen) state.splitView = false;
        renderSidebar();
        renderWorkspace({ force: true });
        return;
      }
      if (cmd === "/abort") {
        const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
        await triggerManualInterrupt(latestChat);
        return;
      }
      if (cmd === "/distill") {
        void window.WorkbenchMemoryPanel?.distillChat?.(chat.id, { force: false });
        return;
      }
      if (cmd === "/archive") {
        await toggleArchiveCollabChat(chat.id, "archived");
      }
    },
    onInputChange: () => {
      refreshRoutePreview();
      syncMentionMenuFromInput();
      const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
      if ((latestChat.timeline || []).length === 0 && typeof triggerPoolPrewarmForChat === "function") {
        triggerPoolPrewarmForChat(latestChat);
      }
    },
    onBeforeKeydown: (ev) => {
      if (mentionCtrl.handleKeydown(ev)) return true;
      if (ev.key === "Escape" && state.openQueuePopover) {
        ev.preventDefault();
        ev.stopPropagation();
        closeQueuePopover();
        return true;
      }
      if (ev.key === "Escape" && state.chatReplyTo.get(chat.id)) {
        ev.preventDefault();
        ev.stopPropagation();
        state.chatReplyTo.delete(chat.id);
        renderWorkspace({ force: true });
        return true;
      }
      return false;
    },
  });

  state.chatComposerCtrls.set(chat.id, {
    container,
    input,
    t3Ctrl,
    draftKey,
    insertMentionById,
    refreshRoutePreview,
  });
  refreshRoutePreview();

  container.querySelectorAll("[data-starter]").forEach((btn) => {
    btn.addEventListener("click", () => sendMessage(btn.getAttribute("data-starter")));
  });
  container.querySelector("[data-send-chat]")?.addEventListener("click", () => t3Ctrl.handleSubmit());

  if (input) {
    input.addEventListener("focus", () => {
      const latestChat = state.chats.find((c) => c.id === chat.id) || chat;
      if ((latestChat.timeline || []).length === 0 && typeof triggerPoolPrewarmForChat === "function") {
        triggerPoolPrewarmForChat(latestChat);
      }
    });
    input.addEventListener("click", () => syncMentionMenuFromInput());
    input.addEventListener("blur", () => {
      setTimeout(() => {
        if (document.activeElement !== input) closeMentionMenu();
      }, 150);
    });
  }
}

// ==================== Pane 2: Independent Auto-Reply Channel Session ====================

function getAutoReplyChannelMeta(item) {
  if (!item || typeof item !== "object") {
    return {
      isPluginChannel: false,
      channel: "default",
      bindingId: "",
      botName: "",
      label: "",
      sidebarLabel: "",
      title: "",
    };
  }
  let channel = typeof item.channel === "string" ? item.channel.trim() : "";
  let bindingId = extractChannelBindingId(item);
  let botName = extractChannelBotName(item);
  const isCustomChannel = (ch) => Boolean(ch && !/^(default|direct|cdp)$/i.test(ch));
  if ((!isCustomChannel(channel) || !bindingId || !botName) && Array.isArray(item.entries)) {
    for (let i = item.entries.length - 1; i >= 0; i--) {
      const ent = item.entries[i];
      if (!ent || typeof ent !== "object") continue;
      const entChannel = typeof ent.channel === "string" ? ent.channel.trim() : "";
      const entBinding = extractChannelBindingId(ent);
      const entBotName = extractChannelBotName(ent);
      if (!channel && entChannel) channel = entChannel;
      if (isCustomChannel(entChannel) || entBinding) {
        if (!isCustomChannel(channel) && entChannel) channel = entChannel;
        if (!bindingId && entBinding) bindingId = entBinding;
        if (!botName && entBotName) botName = entBotName;
      }
      if (isCustomChannel(channel) && bindingId && botName) break;
    }
  }
  const isPluginChannel = isCustomChannel(channel) || Boolean(bindingId);
  const resolvedChannel = channel || (bindingId ? "plugin" : "default");
  const channelDisplay = resolvedChannel
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
  const label = !isPluginChannel
    ? ""
    : botName || channelDisplay || "通道插件";
  const sidebarLabel = !isPluginChannel
    ? ""
    : botName
      ? botName.length > 16
        ? `${botName.slice(0, 15)}…`
        : botName
      : channelDisplay || "通道";
  const title = isPluginChannel
    ? [
        `通道: ${resolvedChannel}`,
        botName ? `机器人: ${botName}` : "",
        bindingId ? `bindingId: ${bindingId}` : "",
      ]
        .filter(Boolean)
        .join(" · ")
    : "";
  return {
    isPluginChannel,
    channel: resolvedChannel,
    bindingId,
    botName,
    label,
    sidebarLabel,
    title,
  };
}

function renderPluginChannelBadge(meta, { variant = "default" } = {}) {
  const m =
    meta && typeof meta === "object" && "isPluginChannel" in meta
      ? meta
      : getAutoReplyChannelMeta(meta);
  if (!m.isPluginChannel) return "";
  const variantCls = variant === "sidebar" ? " is-sidebar" : variant === "compact" ? " is-compact" : "";
  const text = variant === "sidebar" ? m.sidebarLabel : m.label;
  return `<span class="ar-channel-badge is-plugin${variantCls}" data-channel="${esc(m.channel)}"${m.bindingId ? ` data-channel-binding-id="${esc(m.bindingId)}"` : ""} title="${esc(m.title)}">${esc(text)}</span>`;
}

function getPeerAvatarChar(name) {
  const cleaned = String(name || "")
    .replace(/^[@\s[\]「」【】()（）]+/, "")
    .trim();
  if (!cleaned) return "访";
  const ch = Array.from(cleaned)[0] || "访";
  return /[a-z]/.test(ch) ? ch.toUpperCase() : ch;
}

function getPeerAvatarVariant(name) {
  const s = String(name || "");
  let hash = 0;
  for (let i = 0; i < s.length; i++) {
    hash = (hash * 31 + s.charCodeAt(i)) | 0;
  }
  return (Math.abs(hash) % 6) + 1;
}

function isBotAuditEntry(entry) {
  if (!entry) return false;
  if (entry.senderType === "BOT" || entry.triage?.scope === "bot") return true;
  const reason = String(entry.reason || "");
  return reason === "bot_sender" || reason.startsWith("bot_");
}

function renderChannelPeerAvatar(name, { size = "md", isBot = false, isGroup = false, title = "" } = {}) {
  const tip = title || name || (isGroup ? "群聊" : "联系人");
  if (isBot) {
    return `<span class="gc-avatar gc-av-${size} gc-av-custom ar-av-bot" title="${esc(tip)}">${SVG.bolt}</span>`;
  }
  if (isGroup && !name) {
    return `<span class="gc-avatar gc-av-${size} gc-av-moderator" title="${esc(tip)}">${SVG.users}</span>`;
  }
  const variant = getPeerAvatarVariant(name || tip);
  const ch = getPeerAvatarChar(name || tip);
  return `<span class="gc-avatar gc-av-${size} ar-av-peer ar-av-peer-${variant}" title="${esc(tip)}"><span class="gc-av-char">${esc(ch)}</span></span>`;
}

function getAutoReplyOwnerSourceMeta(reason) {
  switch (reason) {
    case "self_message":
      return { label: "本人亲发", cls: "" };
    case "self_message_delegated":
      return { label: "本人委托", cls: "is-delegated" };
    case "owner_session_prompt":
      return { label: "主人指示 Agent", cls: "is-prompt" };
    case "owner_direct_send":
      return { label: "控制台直发", cls: "is-direct" };
    case "master_direct_send":
      return { label: "主对话代发", cls: "is-direct" };
    default:
      return { label: "我", cls: "" };
  }
}

function renderAutoReplyPane(container, chat, { slotName = "", isSecondary = false } = {}) {
  const resolvedSlotName = slotName || (isSecondary ? "secondary" : "primary");
  if (typeof container?._gcProseResizeCleanup === "function") {
    container._gcProseResizeCleanup();
    container._gcProseResizeCleanup = null;
  }
  if (!chat) {
    container.innerHTML = `
      <div class="chat-pane gc-pane ar-pane">
        <header class="chat-topbar" data-window-drag-region>
          <div class="topbar-left">
            ${!isSecondary ? renderMobileNavBtnHtml() : ""}
            ${!isSecondary ? renderSidebarExpandBtnHtml() : ""}
          </div>
        </header>
        <div class="gc-body">
          <div class="gc-chat-main">
            <div class="chat-scroll" data-timeline-scroll data-timeline-ready="0">
              <div class="chat-column gc-column gc-stream ar-stream">
                <div class="editorial-empty gc-empty ar-empty">
                  <div class="gc-empty-avatars">
                    ${renderRoleAvatar("autoreply", { size: "md", label: "自动回复" })}
                  </div>
                  <div>
                    <h2>该外部会话暂无记录</h2>
                    <p>从左侧选择其他自动回复会话，或点击「+」直接打开目标外部会话。</p>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>`;
    return;
  }

  const snap = captureComposerState(container, { slotName: resolvedSlotName });
  const draftKey = `autoreply:${chat.sessionId}`;
  const arProseScopeKey = `ar:${chat.sessionId}`;
  const threadsOpen = state.autoReplyThreadsOpen.has(chat.sessionId);
  const isComposerExpanded = state.composerExpanded.has(draftKey);
  const convs = chat.threadInfo?.conversations || [];
  const entries = Array.isArray(chat.entries) ? chat.entries : [];
  const chatChannelMeta = getAutoReplyChannelMeta(chat);

  const OWNER_INCOMING_REASONS = new Set(["owner_session_prompt", "self_message", "self_message_delegated"]);
  const OWNER_DIRECT_REPLY_REASONS = new Set(["owner_direct_send", "master_direct_send"]);
  const SYNTHETIC_DIRECT_REASONS = new Set(["owner_direct_send", "master_direct_send", "collab_chat_reply"]);

  let lastOwnerBlockKey = "";
  let lastAgentReplyId = "";
  for (let idx = entries.length - 1; idx >= 0; idx--) {
    const ent = entries[idx];
    if (!lastOwnerBlockKey) {
      if (ent.replyText && OWNER_DIRECT_REPLY_REASONS.has(ent.reason)) {
        lastOwnerBlockKey = `ar-reply-${ent.id}`;
      } else if (!SYNTHETIC_DIRECT_REASONS.has(ent.reason) && (ent.text || ent.cleanText) && OWNER_INCOMING_REASONS.has(ent.reason)) {
        lastOwnerBlockKey = `ar-in-${ent.id}`;
      }
    }
    if (!lastAgentReplyId && ent.replyText && !OWNER_DIRECT_REPLY_REASONS.has(ent.reason)) {
      lastAgentReplyId = ent.id;
    }
    if (lastOwnerBlockKey && lastAgentReplyId) break;
  }

  let streamHtml = "";
  if (!entries.length) {
    const cooldownMin = Math.ceil((chat.humanCooldownRemainingMs || 0) / 60000);
    streamHtml = `
      <div class="editorial-empty gc-empty ar-empty">
        <div class="gc-empty-avatars">
          ${renderChannelPeerAvatar(chat.sessionTitle || chat.sessionId, { size: "md", isGroup: chat.chatType === "group" })}
          ${renderRoleAvatar("autoreply", { size: "md", label: "Agent 自动回复" })}
        </div>
        <div>
          <h2>${esc(chat.sessionTitle || chat.sessionId)}</h2>
          <p>${
            chatChannelMeta.isPluginChannel
              ? `该 ${esc(chatChannelMeta.label || "插件通道")} ${chat.chatType === "group" ? "群聊" : "私聊"}会话暂无消息记录。可在下方直接发送消息，或切换为「Agent 起草并发送」结合会话上下文代为回复。`
              : `该外部${chat.chatType === "group" ? "群聊" : "私聊"}会话暂无消息记录。可在下方直接发送纯文本消息，或切换为「Agent 起草并发送」结合会话上下文代为回复。`
          }</p>
        </div>
        <div class="gc-empty-members">
          <span class="gc-empty-member-chip ar-empty-chip is-static">
            <span class="status-dot ${chat.humanCooldownActive ? "amber" : "green"}"></span>
            <span>${chat.humanCooldownActive ? `本人冷却中 (${cooldownMin}m)` : "自动响应就绪"}</span>
          </span>
          <span class="gc-empty-member-chip ar-empty-chip is-static">
            <span>${chat.chatType === "group" ? "外部群聊" : "外部私聊"}</span>
            <span class="gc-empty-member-role mono">${esc(chat.sessionId)}</span>
          </span>
          ${
            chatChannelMeta.isPluginChannel
              ? `<span class="gc-empty-member-chip ar-empty-chip is-static" data-channel="${esc(chatChannelMeta.channel)}" title="${esc(chatChannelMeta.title)}">
                   <span>${esc(chatChannelMeta.label)}</span>
                   ${chatChannelMeta.bindingId ? `<span class="gc-empty-member-role mono">${esc(chatChannelMeta.bindingId)}</span>` : ""}
                 </span>`
              : ""
          }
          ${
            convs.length
              ? `<button type="button" class="gc-empty-member-chip" data-ar-toggle-threads>
                   ${SVG.layers}
                   <span>${convs.length} 个活跃线程</span>
                 </button>`
              : ""
          }
          <button type="button" class="gc-empty-member-chip" data-ar-escalate-session>
            ${SVG.users}
            <span>转协作对话</span>
          </button>
        </div>
      </div>`;
  } else {
    const parts = [];
    let prevTs = 0;
    let prevSenderKey = "";
    let prevKind = "";
    let prevMuted = false;

    const maybePushTimeDivider = (ts) => {
      if (ts && (!prevTs || ts - prevTs > 5 * 60 * 1000)) {
        parts.push(`<div class="gc-time-divider"><span>${esc(fmtGroupDividerTime(ts))}</span></div>`);
        prevSenderKey = "";
        prevKind = "";
      }
    };

    for (const e of entries) {
      const isSyntheticDirect = SYNTHETIC_DIRECT_REASONS.has(e.reason);
      const entryChannelMeta = getAutoReplyChannelMeta(e);
      const entryChannelBadgeHtml = entryChannelMeta.isPluginChannel
        ? renderPluginChannelBadge(entryChannelMeta, { variant: "compact" })
        : "";

      // 1. Incoming peer message OR Owner message / prompt
      if (!isSyntheticDirect && (e.text || e.cleanText)) {
        const msgTs = e.receivedAt || 0;
        maybePushTimeDivider(msgTs);
        const isOwner = OWNER_INCOMING_REASONS.has(e.reason);
        const rawBodyText = !isOwner && entryChannelMeta.isPluginChannel
          ? e.cleanText || e.text || ""
          : e.text || e.cleanText || "";

        if (isOwner) {
          const sourceMeta = getAutoReplyOwnerSourceMeta(e.reason);
          const quotesHtml = (e.quotes || [])
            .map(
              (q) => `
              <div class="gc-quote-block owner-quote ar-quote-static">
                <span class="gc-quote-author">${esc(q.fromName || q.fromId || "引用")}</span>
                <span class="gc-quote-snippet">${esc(q.text || "")}</span>
              </div>`,
            )
            .join("");
          const showOwnerStatus =
            e.reason === "owner_session_prompt" ||
            e.status === "processing" ||
            e.status === "error" ||
            e.status === "replied";
          const blockKey = `ar-in-${e.id}`;
          const ownerTextHtml = renderCollapsibleProseHtml({
            msgId: blockKey,
            innerHtml: `<div class="prose ar-owner-prose">${renderSafeMarkdown(rawBodyText)}</div>`,
            defaultExpanded: blockKey === lastOwnerBlockKey,
            threshold: 360,
            clamp: 280,
          });
          parts.push(`
            <article class="gc-row gc-row-owner is-owner ar-row-owner" data-audit-id="${esc(e.id)}" data-audit-role="incoming">
              <div class="gc-msg-col gc-msg-col-owner">
                <div class="gc-msg-head gc-msg-head-owner">
                  <span class="ar-owner-source-tag ${sourceMeta.cls}">${esc(sourceMeta.label)}</span>
                  ${entryChannelBadgeHtml}
                  ${showOwnerStatus ? statusTag(e) : ""}
                  <span class="gc-msg-time" title="${esc(fmtTime(msgTs))}">${fmtTimeShort(msgTs)}</span>
                </div>
                <div class="gc-bubble gc-bubble-owner">
                  ${quotesHtml}
                  ${ownerTextHtml}
                </div>
              </div>
              ${renderRoleAvatar("owner", { size: "md", label: "我" })}
            </article>`);
          prevTs = msgTs || prevTs;
          prevSenderKey = "owner";
          prevKind = "owner";
          prevMuted = false;
        } else {
          const isBot = isBotAuditEntry(e);
          const isMuted = e.status === "skipped" || e.status === "paused" || e.status === "no_reply";
          const isPaused = e.status === "paused";
          const canDispatch =
            e.status !== "processing" &&
            ["skipped", "paused", "error", "no_reply"].includes(e.status);
          const dispatchOpen = canDispatch && state.autoReplyDispatchOpen.has(e.id);
          const senderName = e.senderName || (isBot ? "机器人" : "联系人");
          const senderKey = `peer:${senderName}:${isBot ? "bot" : "human"}:${entryChannelMeta.channel}`;
          const hasQuotes = Array.isArray(e.quotes) && e.quotes.length > 0;
          const compactGrouped =
            prevKind === "peer" &&
            prevSenderKey === senderKey &&
            prevMuted === isMuted &&
            prevTs &&
            msgTs - prevTs < 3 * 60 * 1000 &&
            !hasQuotes &&
            !dispatchOpen;

          const quotesHtml = (e.quotes || [])
            .map(
              (q) => `
              <div class="gc-quote-block ar-quote-static">
                <span class="gc-quote-author">${esc(q.fromName || q.fromId || "引用")}</span>
                <span class="gc-quote-snippet">${esc(q.text || "")}</span>
              </div>`,
            )
            .join("");

          const triagePrefix =
            e.triage?.scope === "bot"
              ? e.triage.shouldAccept
                ? e.triage.collabAction === "reuse"
                  ? "机器人分诊 · 复用协作群"
                  : "机器人分诊 · 新建协作群"
                : "机器人分诊 · 忽略"
              : "快速模型判定";
          const triageToneCls =
            e.triage?.error
              ? "is-warn"
              : e.triage?.scope === "bot"
                ? e.triage.shouldAccept
                  ? "is-accept"
                  : ""
                : e.triage?.shouldReply
                  ? "is-accept"
                  : "";
          const triageNoteHtml = e.triage?.reason
            ? `<div class="ar-triage-note ${triageToneCls}">
                 <span class="ar-triage-label">${SVG.sparkles}<span>${esc(triagePrefix)}${e.triage.elapsedMs ? ` · ${fmtDuration(e.triage.elapsedMs)}` : ""}</span></span>
                 <span class="ar-triage-reason">${esc(e.triage.reason)}</span>
               </div>`
            : "";

          const linkedChatBtn = e.escalatedChatId
            ? `<button type="button" class="gc-act-btn is-accent ar-linked-btn" data-jump-chat="${esc(e.escalatedChatId)}" title="前往关联协作对话"><span>关联对话</span>${SVG.arrowRight}</button>`
            : "";

          const hoverBtns = [];
          if (canDispatch) {
            hoverBtns.push(
              `<button type="button" class="gc-act-btn ${dispatchOpen ? "active" : ""}" data-ar-open-dispatch="${esc(e.id)}" title="补充指示并派发 Agent 回复">${SVG.sparkles}<span>派发回复</span></button>`,
            );
            if (!e.escalatedChatId) {
              hoverBtns.push(
                `<button type="button" class="gc-act-btn" data-ar-escalate-audit="${esc(e.id)}" title="转入协作对话跟进">${SVG.users}<span>转协作对话</span></button>`,
              );
            }
          } else if (!e.escalatedChatId) {
            hoverBtns.push(
              `<button type="button" class="gc-act-btn" data-ar-escalate-audit="${esc(e.id)}" title="转入协作对话跟进">${SVG.users}<span>转协作对话</span></button>`,
            );
          }

          const hasHoverActions = hoverBtns.length > 0;
          const hoverActionsHtml = hasHoverActions
            ? `<div class="gc-hover-actions">${hoverBtns.join("")}</div>
               <button type="button" class="gc-msg-more-btn" data-toggle-msg-actions title="消息操作" aria-label="消息操作" aria-expanded="false">${SVG.moreHorizontal}</button>`
            : "";

          const reasonStr = reasonText(e.reason);
          const peerTextHtml = renderCollapsibleProseHtml({
            msgId: `ar-in-${e.id}`,
            innerHtml: `<div class="prose ar-peer-prose">${renderSafeMarkdown(rawBodyText)}</div>`,
            defaultExpanded: !isMuted,
            threshold: 410,
            clamp: 360,
          });

          const dispatchBarHtml = canDispatch
            ? `<div class="ar-dispatch-bar inline-dispatch-bar ${dispatchOpen ? "" : "hidden"}" data-dispatch-bar="${esc(e.id)}">
                 <input type="text" class="input inline-dispatch-input ar-dispatch-input" data-dispatch-note="${esc(e.id)}" placeholder="可选补充指示（Enter 立即派发，Esc 取消）..." />
                 <button type="button" class="btn btn-primary btn-xs" data-inline-dispatch="${esc(e.id)}">确认派发</button>
                 <button type="button" class="btn btn-ghost btn-xs" data-ar-cancel-dispatch="${esc(e.id)}">取消</button>
               </div>`
            : "";

          parts.push(`
            <article class="gc-row gc-row-member ar-row-peer ${compactGrouped ? "gc-grouped" : ""} ${isMuted ? "ar-is-muted" : ""} ${isPaused ? "ar-is-paused" : ""} ${dispatchOpen ? "has-dispatch-open" : ""}" data-audit-id="${esc(e.id)}" data-audit-role="incoming">
              ${compactGrouped ? '<div class="gc-avatar-spacer"></div>' : renderChannelPeerAvatar(senderName, { size: "md", isBot })}
              <div class="gc-msg-col">
                <div class="gc-msg-head ${compactGrouped ? "is-compact" : ""}">
                  ${compactGrouped ? "" : `<span class="gc-sender-name">${esc(senderName)}</span>`}
                  ${isBot && !compactGrouped ? '<span class="gc-role-badge gc-role-custom">机器人</span>' : ""}
                  ${entryChannelBadgeHtml}
                  ${statusTag(e)}
                  ${reasonStr ? `<span class="ar-reason-meta" title="${esc(reasonStr)}">${esc(reasonStr)}</span>` : ""}
                  <span class="gc-msg-time" title="${esc(fmtTime(msgTs))}">${fmtTimeShort(msgTs)}</span>
                  ${linkedChatBtn}
                  ${hoverActionsHtml}
                </div>
                <div class="gc-bubble gc-bubble-member ar-bubble-peer ${isMuted ? "is-muted" : ""} ${isPaused ? "is-paused" : ""}">
                  ${quotesHtml}
                  ${peerTextHtml}
                  ${triageNoteHtml}
                </div>
                ${dispatchBarHtml}
              </div>
            </article>`);
          prevTs = msgTs || prevTs;
          prevSenderKey = senderKey;
          prevKind = "peer";
          prevMuted = isMuted;
        }
      }

      // 2. Processing live bubble (aligned with renderLiveMemberBubbleHtml)
      if (e.status === "processing") {
        const procTs = e.updatedAt || e.receivedAt || 0;
        maybePushTimeDivider(procTs);
        const liveWl = Array.isArray(e.liveWorkLog) ? e.liveWorkLog : [];
        const arFallbackText =
          (typeof normalizeLiveActivityText === "function"
            ? normalizeLiveActivityText(e.liveActivity)
            : String(e.liveActivity || "").trim()) || "正在思考并生成回复...";
        const elapsed = e.receivedAt ? fmtDuration(Math.max(0, Date.now() - e.receivedAt)) : "";
        parts.push(`
          <div class="gc-row gc-row-member gc-row-live ar-row-processing" data-audit-id="${esc(e.id)}" data-audit-role="processing" data-role="autoreply">
            ${renderRoleAvatar("autoreply", { size: "md", label: "Agent 自动回复", busy: true })}
            <div class="gc-msg-col">
              <div class="gc-msg-head">
                <span class="gc-sender-name">Agent 自动回复</span>
                <span class="gc-role-badge gc-role-autoreply">自动回复</span>
                ${entryChannelBadgeHtml}
                <span class="gc-live-pill"><span class="shimmer-text">处理中</span></span>
                ${elapsed ? `<span class="gc-msg-time mono">${esc(elapsed)}</span>` : ""}
              </div>
              <div class="gc-bubble gc-bubble-member gc-bubble-live" data-role="autoreply">
                <div class="gc-live-card-body">
                  ${
                    liveWl.length
                      ? renderWorkLogGroup(liveWl, {
                          groupId: `live:ar:${e.id}`,
                          isLive: true,
                          titlePrefix: "正在思考并生成回复...",
                          fallbackActivity: e.liveActivity || "",
                          compactDefault: true,
                        })
                      : `<div class="gc-typing-line">
                           <span class="gc-typing-dots"><span></span><span></span><span></span></span>
                           <span class="shimmer-text" title="${esc(arFallbackText)}">${esc(arFallbackText)}</span>
                         </div>`
                  }
                </div>
              </div>
            </div>
          </div>`);
        prevTs = procTs || prevTs;
        prevSenderKey = "agent:processing";
        prevKind = "processing";
        prevMuted = false;
      }

      // 3. Reply block (Owner direct send -> right bubble; Agent / Collab / Dry-Run -> left bubble)
      if (e.replyText) {
        const replyTs = e.updatedAt || e.receivedAt || 0;
        maybePushTimeDivider(replyTs);
        const isOwnerDirect = OWNER_DIRECT_REPLY_REASONS.has(e.reason);
        const isCollabReply = e.reason === "collab_chat_reply";
        const isDryRun = e.status === "dry_run";
        const durHtml = e.timing?.totalMs ? `<span class="gc-msg-meta-item">· ${fmtDuration(e.timing.totalMs)}</span>` : "";
        const routeTag = e.routing?.action ? `<span class="tag">${esc(e.routing.action)}</span>` : "";

        const inlineWorkLog =
          Array.isArray(e.workLog) && e.workLog.length
            ? renderWorkLogGroup(e.workLog, {
                groupId: `ar:${e.id}`,
                totalDurationMs: e.timing?.agentMs || 0,
                hideDuration: Boolean(e.timing?.totalMs),
                compactDefault: !state.expandTraces,
              })
            : "";

        const cid = e.routing?.conversationId || "";
        let traceBtnOrBlock = "";
        if (!inlineWorkLog && cid) {
          const isOpen = state.inlineAuditTraceOpen.has(e.id);
          const tr = state.conversationTraces.get(cid);
          if (isOpen && tr?.loaded && tr.found && tr.turns?.length) {
            const lastTurn = tr.turns[tr.turns.length - 1];
            traceBtnOrBlock = renderWorkLogGroup(lastTurn.workLog, {
              groupId: `ar-hist:${e.id}`,
              titlePrefix: `历史轨迹 (${cid.slice(0, 8)})`,
              diffStats: lastTurn.diffStats,
            });
          } else if (isOpen && tr?.loading) {
            traceBtnOrBlock = '<div class="ar-trace-loading"><span class="shimmer-text">加载思考与工具轨迹中...</span></div>';
          } else if (isOpen && tr?.loaded && (!tr.found || !tr.turns?.length)) {
            traceBtnOrBlock = `<div class="ar-trace-empty">暂无可回溯的历史轨迹 (${esc(cid.slice(0, 8))})</div>`;
          } else {
            traceBtnOrBlock = `<button type="button" class="ar-trace-btn" data-load-ar-trace="${esc(e.id)}" data-trace-cid="${esc(cid)}">${SVG.brain}<span>查看思考与工具轨迹</span><span class="mono muted">${esc(cid.slice(0, 8))}</span></button>`;
          }
        }

        const blockKey = `ar-reply-${e.id}`;

        if (isOwnerDirect) {
          const sourceMeta = getAutoReplyOwnerSourceMeta(e.reason);
          const ownerReplyHtml = renderCollapsibleProseHtml({
            msgId: blockKey,
            innerHtml: `<div class="prose ar-owner-prose">${renderSafeMarkdown(e.replyText)}</div>`,
            defaultExpanded: blockKey === lastOwnerBlockKey,
            threshold: 360,
            clamp: 280,
          });
          parts.push(`
            <article class="gc-row gc-row-owner is-owner ar-row-owner" data-audit-id="${esc(e.id)}" data-audit-role="reply">
              <div class="gc-msg-col gc-msg-col-owner">
                <div class="gc-msg-head gc-msg-head-owner">
                  <span class="ar-owner-source-tag ${sourceMeta.cls}">${esc(sourceMeta.label)}</span>
                  ${entryChannelBadgeHtml}
                  ${routeTag}
                  ${durHtml}
                  <span class="gc-msg-time" title="${esc(fmtTime(replyTs))}">${fmtTimeShort(replyTs)}</span>
                </div>
                <div class="gc-bubble gc-bubble-owner">
                  ${inlineWorkLog}
                  ${traceBtnOrBlock}
                  ${ownerReplyHtml}
                </div>
              </div>
              ${renderRoleAvatar("owner", { size: "md", label: "我" })}
            </article>`);
          prevTs = replyTs || prevTs;
          prevSenderKey = "owner";
          prevKind = "owner";
          prevMuted = false;
        } else {
          const role = isCollabReply ? "moderator" : "autoreply";
          const authorLabel = isCollabReply ? "协作对话回发" : "Agent 自动回复";
          const badgeHtml = isCollabReply
            ? '<span class="gc-role-badge gc-role-moderator">协作回发</span>'
            : isDryRun
              ? '<span class="tag tag-amber">Dry-Run</span>'
              : '<span class="gc-role-badge gc-role-autoreply">自动回复</span>';
          const wlMeta = aggregateWorkLogMeta({ workLog: e.workLog });
          const proseHtml = renderCollapsibleProseHtml({
            msgId: blockKey,
            innerHtml: `<div class="prose">${renderSafeMarkdown(e.replyText)}</div>`,
            defaultExpanded: e.id === lastAgentReplyId,
            threshold: e.id === lastAgentReplyId ? 760 : 410,
            clamp: 360,
          });
          const linkedChatBtn =
            isSyntheticDirect && e.escalatedChatId
              ? `<button type="button" class="gc-act-btn is-accent ar-linked-btn" data-jump-chat="${esc(e.escalatedChatId)}" title="前往关联协作对话"><span>关联对话</span>${SVG.arrowRight}</button>`
              : "";

          parts.push(`
            <article class="gc-row gc-row-member gc-row-moderator ar-row-agent" data-audit-id="${esc(e.id)}" data-audit-role="reply" data-role="${esc(role)}">
              ${renderRoleAvatar(role, { size: "md", label: authorLabel })}
              <div class="gc-msg-col">
                <div class="gc-msg-head">
                  <span class="gc-sender-name">${esc(authorLabel)}</span>
                  ${badgeHtml}
                  ${entryChannelBadgeHtml}
                  ${routeTag}
                  <span class="gc-msg-time" title="${esc(fmtTime(replyTs))}">${fmtTimeShort(replyTs)}</span>
                  ${durHtml}
                  ${renderDiffStatHtml(wlMeta.diffStats)}
                  ${linkedChatBtn}
                </div>
                <div class="gc-bubble gc-bubble-member gc-bubble-moderator ar-bubble-agent ${isDryRun ? "is-dry-run" : ""}" data-role="${esc(role)}">
                  ${inlineWorkLog}
                  ${traceBtnOrBlock}
                  ${proseHtml}
                </div>
              </div>
            </article>`);
          prevTs = replyTs || prevTs;
          prevSenderKey = `agent:${role}`;
          prevKind = "agent";
          prevMuted = false;
        }
      }

      // 4. Error block
      if (e.error) {
        const errTs = e.updatedAt || e.receivedAt || 0;
        maybePushTimeDivider(errTs);
        const errorWorkLog =
          !e.replyText && Array.isArray(e.workLog) && e.workLog.length
            ? renderWorkLogGroup(e.workLog, {
                groupId: `ar-err:${e.id}`,
                compactDefault: !state.expandTraces,
              })
            : "";
        parts.push(`
          <article class="gc-row gc-row-member gc-level-error ar-row-error" data-audit-id="${esc(e.id)}" data-audit-role="error" data-role="autoreply">
            ${renderRoleAvatar("autoreply", { size: "md", label: "Agent 自动回复", status: "error" })}
            <div class="gc-msg-col">
              <div class="gc-msg-head">
                <span class="gc-sender-name">Agent 自动回复</span>
                <span class="tag tag-red">报错</span>
                ${entryChannelBadgeHtml}
                <span class="gc-msg-time" title="${esc(fmtTime(errTs))}">${fmtTimeShort(errTs)}</span>
              </div>
              <div class="gc-bubble gc-bubble-member is-error" data-role="autoreply">
                ${errorWorkLog}
                <div class="ar-error-text">出错：${esc(e.error)}</div>
              </div>
            </div>
          </article>`);
        prevTs = errTs || prevTs;
        prevSenderKey = "agent:error";
        prevKind = "error";
        prevMuted = false;
      }
    }
    streamHtml = parts.join("");
  }

  const arStatsTitle = [
    `会话 ID: ${chat.sessionId}`,
    chatChannelMeta.isPluginChannel ? chatChannelMeta.title : "",
    `已回 ${chat.repliedCount} · 跳过 ${chat.skippedCount}`,
    chat.pausedCount ? `暂停 ${chat.pausedCount}` : "",
    chat.errorCount ? `报错 ${chat.errorCount}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const cooldownMin = Math.ceil((chat.humanCooldownRemainingMs || 0) / 60000);
  const arStatusTagHtml = chat.humanCooldownActive
    ? `<span class="tag tag-amber" title="${esc(arStatsTitle)}">冷却 ${cooldownMin}m</span>`
    : `<span class="tag tag-green" title="${esc(arStatsTitle)}">自动响应</span>`;
  const arStatSummary = [
    `回 ${chat.repliedCount}`,
    `跳 ${chat.skippedCount}`,
    chat.pausedCount ? `停 ${chat.pausedCount}` : "",
    chat.errorCount ? `错 ${chat.errorCount}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  const threadsDrawerHtml = threadsOpen
    ? `
      <aside class="gc-members-drawer ar-threads-drawer" aria-label="线程上下文">
        <div class="gc-drawer-head">
          <div class="gc-drawer-title">
            ${SVG.layers}
            <span>线程上下文</span>
            <span class="tb-wb-badge">${convs.length}</span>
          </div>
          <button type="button" class="icon-btn" data-ar-toggle-threads title="关闭线程上下文" aria-label="关闭线程上下文">${SVG.close}</button>
        </div>
        <div class="gc-drawer-scroll">
          <div class="gc-member-section">
            <div class="gc-member-sec-title">会话统计</div>
            <div class="gc-drawer-card ar-drawer-summary-card">
              <div class="ar-drawer-stats-grid">
                <div class="ar-drawer-stat-cell">
                  <span class="ar-drawer-stat-val">${chat.threadInfo?.agentOutgoingCount || 0}</span>
                  <span class="ar-drawer-stat-lbl">Agent 代发</span>
                </div>
                <div class="ar-drawer-stat-cell">
                  <span class="ar-drawer-stat-val">${chat.threadInfo?.humanMessageCount || 0}</span>
                  <span class="ar-drawer-stat-lbl">本人亲发</span>
                </div>
                <div class="ar-drawer-stat-cell">
                  <span class="ar-drawer-stat-val">${chat.threadInfo?.humanDelegatedCount || 0}</span>
                  <span class="ar-drawer-stat-lbl">委托</span>
                </div>
              </div>
              <div class="gc-drawer-card-meta">
                <span class="mono truncate" title="${esc(chat.sessionId)}">ID: ${esc(chat.sessionId)}</span>
              </div>
              ${
                chatChannelMeta.isPluginChannel
                  ? `<div class="gc-drawer-card-meta">
                       <span class="mono truncate" title="${esc(chatChannelMeta.title)}">${esc(chatChannelMeta.label)}${chatChannelMeta.bindingId ? ` · ${esc(chatChannelMeta.bindingId)}` : ""}</span>
                     </div>`
                  : ""
              }
              ${
                chat.humanCooldownActive
                  ? `<div class="gc-drawer-card-actions">
                       <button type="button" class="gc-drawer-mini-btn primary" data-ar-clear-cooldown>解除冷却 (${cooldownMin}m)</button>
                     </div>`
                  : ""
              }
            </div>
          </div>

          <div class="gc-member-section">
            <div class="gc-member-sec-title">活跃 Antigravity 线程 (${convs.length})</div>
            ${
              convs.length
                ? convs
                    .map(
                      (c) => `
                  <div class="gc-drawer-card ar-thread-card">
                    <div class="gc-drawer-card-head">
                      <span class="ar-thread-topic" title="${esc(c.topicSummary || "(未命名话题)")}">${esc(c.topicSummary || "(未命名话题)")}</span>
                      <button type="button" class="gc-drawer-mini-btn danger" data-ar-del-conv="${esc(c.conversationId)}" title="删除此上下文线程">删除</button>
                    </div>
                    <div class="gc-drawer-card-meta">
                      <span class="mono">R${c.turnCount || 1} · ${esc(fmtAgo(c.lastActiveAt))}${c.conversationId ? ` · ${esc(String(c.conversationId).slice(0, 8))}` : ""}</span>
                    </div>
                  </div>`,
                    )
                    .join("")
                : '<div class="ar-drawer-empty">暂无活跃 Antigravity 线程</div>'
            }
          </div>
        </div>
        <div class="gc-drawer-footer ar-drawer-footer">
          <button type="button" class="btn btn-danger btn-xs" data-ar-clear-session>清空会话上下文</button>
        </div>
      </aside>`
    : "";

  const placeholderText =
    state.autoReplyComposerMode === "direct"
      ? chatChannelMeta.isPluginChannel
        ? `通过 ${chatChannelMeta.label || "插件通道"} 向 ${chat.sessionTitle || chat.sessionId} 直接发送消息...`
        : `直接给 ${chat.sessionTitle || chat.sessionId} 发送纯文本消息...`
      : "输入要点，让 Agent 结合该会话上下文起草并发送...";
  const directModeLabel = chatChannelMeta.isPluginChannel
    ? `直发 ${chatChannelMeta.sidebarLabel || "通道"}`
    : "直发通道（纯文本）";
  const directModeTitle = chatChannelMeta.isPluginChannel
    ? `直接通过 ${chatChannelMeta.label || "插件通道"} 发送到该会话`
    : "直接以纯文本发送到外部会话";

  container.innerHTML = `
    <div class="chat-pane gc-pane ar-pane">
      <header class="chat-topbar" data-window-drag-region>
        <div class="topbar-left">
          ${!isSecondary ? renderMobileNavBtnHtml() : ""}
          ${!isSecondary ? renderSidebarExpandBtnHtml() : ""}
          ${renderStatusIndicator(chat.processingCount > 0, autoReplyDotColor(chat))}
          <span class="topbar-title ar-topbar-title" title="${esc(`${chat.sessionTitle || chat.sessionId} (${chat.sessionId})`)}">${esc(chat.sessionTitle || chat.sessionId)}</span>
          <span class="tag ar-type-tag">${chat.chatType === "group" ? "群聊" : "私聊"}</span>
          ${chatChannelMeta.isPluginChannel ? renderPluginChannelBadge(chatChannelMeta) : ""}
          ${arStatusTagHtml}
          <span class="ar-topbar-stat" title="${esc(arStatsTitle)}">${esc(arStatSummary)}</span>
        </div>
        <div class="topbar-actions">
          ${chat.humanCooldownActive ? `<button type="button" class="tb-btn ar-cooldown-btn" data-ar-clear-cooldown title="解除本人发言冷却">${SVG.play}<span class="ar-btn-label">解除冷却</span></button>` : ""}
          <button type="button" class="tb-btn ar-escalate-btn" data-ar-escalate-session title="基于当前外部会话新建一个关联协作对话群">${SVG.users}<span class="ar-btn-label">转协作对话</span></button>
          <button type="button" class="tb-btn ar-threads-btn ${threadsOpen ? "active" : ""}" data-ar-toggle-threads title="展开或收起线程上下文 (${convs.length})" aria-label="线程 (${convs.length})">
            ${SVG.layers}<span class="ar-btn-label">线程</span>${convs.length ? `<span class="tb-wb-badge">${convs.length}</span>` : ""}
          </button>
          ${
            isSecondary
              ? `<button type="button" class="icon-btn" data-close-split title="关闭分屏">${SVG.close}</button>`
              : `<button type="button" class="tb-btn tb-split-btn ${state.splitView ? "active" : ""}" data-toggle-split title="${state.splitView ? "退出分屏" : "分屏对照任意两个对话"}" aria-label="${state.splitView ? "退出分屏" : "分屏"}" aria-pressed="${state.splitView ? "true" : "false"}">${SVG.split}</button>`
          }
        </div>
      </header>

      <div class="gc-body">
        <div class="gc-chat-main">
          <div class="chat-scroll" data-timeline-scroll data-timeline-key="${esc(draftKey)}" data-timeline-ready="${entries.length > 0 ? "1" : "0"}" data-timeline-restored="0">
            <div class="chat-column gc-column gc-stream ar-stream">${streamHtml}</div>
          </div>

          <div class="composer-dock t3-dock">
            <div class="composer-container t3-composer-container gc-composer-container">
              <div class="composer-box t3-composer-box ar-composer-box ${isComposerExpanded ? "is-expanded" : ""} ${state.autoReplyComposerMode === "agent" ? "is-agent-mode" : ""}" data-t3-box>
                <div class="t3-textarea-wrap ${isComposerExpanded ? "has-expand-btn" : ""}" data-t3-textarea-wrap>
                  <textarea class="composer-textarea" rows="2" data-composer-input data-draft-key="${esc(draftKey)}" placeholder="${esc(placeholderText)}"></textarea>
                  <button type="button" class="t3-expand-btn ${isComposerExpanded ? "" : "hidden"}" data-t3-expand-btn title="${isComposerExpanded ? "收起输入框" : "展开多行编辑"}" aria-label="展开或收起输入框">
                    ${isComposerExpanded ? SVG.shrink : SVG.expand}
                  </button>
                </div>
                <div class="composer-bar t3-composer-bar">
                  <div class="t3-bar-left">
                    <div class="t3-seg ar-mode-seg" role="tablist" aria-label="发送模式">
                      <button type="button" role="tab" aria-selected="${state.autoReplyComposerMode === "direct" ? "true" : "false"}" class="t3-seg-btn ar-mode-btn ${state.autoReplyComposerMode === "direct" ? "active" : ""}" data-ar-mode="direct" title="${esc(directModeTitle)}">
                        ${SVG.chat}<span>${esc(directModeLabel)}</span>
                      </button>
                      <button type="button" role="tab" aria-selected="${state.autoReplyComposerMode === "agent" ? "true" : "false"}" class="t3-seg-btn ar-mode-btn ${state.autoReplyComposerMode === "agent" ? "active" : ""}" data-ar-mode="agent" title="输入要点，由 Agent 结合该会话上下文起草并发送">
                        ${SVG.sparkles}<span>Agent 起草并发送</span>
                      </button>
                    </div>
                  </div>
                  <div class="t3-bar-right">
                    <span class="t3-char-meta hidden" data-t3-char-meta></span>
                    <span class="kbd-hint">⌘↵</span>
                    <button type="button" class="send-circle-btn" data-send-ar title="发送 (⌘+Enter)" aria-label="发送">${SVG.send}</button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>

        ${threadsDrawerHtml}
      </div>
    </div>`;

  bindWorkLogInteractions(container);
  hydrateCollapsibleProse(container, arProseScopeKey);
  observeCollabProseResize(container, arProseScopeKey);
  restoreComposerState(container, snap, draftKey, {
    slotName: resolvedSlotName,
    skipTimelineScroll: shouldSuppressTimelineAutoScroll(container, "autoreply", chat.sessionId),
  });
  if (typeof reapplyPendingTimelineScroll === "function") {
    reapplyPendingTimelineScroll(container);
  }

  // Composer expand button & char meta (aligned with bindT3Composer)
  const inputEl = container.querySelector("[data-composer-input]");
  const boxEl = container.querySelector("[data-t3-box]");
  const textareaWrapEl = container.querySelector("[data-t3-textarea-wrap]");
  const expandBtnEl = container.querySelector("[data-t3-expand-btn]");
  const charMetaEl = container.querySelector("[data-t3-char-meta]");
  const sendBtnEl = container.querySelector("[data-send-ar]");

  const syncArSendState = () => {
    if (!sendBtnEl) return;
    if (sendBtnEl.dataset?.sending === "1") {
      sendBtnEl.disabled = true;
      return;
    }
    const hasText = Boolean(String(inputEl?.value || "").trim());
    const hasComments = Boolean(window.WorkbenchSelectionComment?.hasDraftComments?.(draftKey));
    sendBtnEl.disabled = !(hasText || hasComments);
  };

  const syncExpandBtnVisibility = () => {
    if (!expandBtnEl || !inputEl) return;
    const expanded = state.composerExpanded.has(draftKey);
    let show = expanded;
    if (!show && inputEl.value) {
      const explicitLines = inputEl.value.split("\n").length;
      if (explicitLines > 3) {
        show = true;
      } else {
        const cs = typeof getComputedStyle === "function" ? getComputedStyle(inputEl) : null;
        const lh = parseFloat(cs?.lineHeight) || 20;
        const padY = (parseFloat(cs?.paddingTop) || 11) + (parseFloat(cs?.paddingBottom) || 6);
        if (inputEl.scrollHeight - padY > lh * 3.15) {
          show = true;
        }
      }
    }
    expandBtnEl.classList.toggle("hidden", !show);
    textareaWrapEl?.classList.toggle("has-expand-btn", show);
  };

  const refreshCharMeta = () => {
    if (!charMetaEl || !inputEl) return;
    const len = inputEl.value.length;
    charMetaEl.textContent = len >= 300 ? `${len} 字` : "";
    charMetaEl.classList.toggle("hidden", len < 300);
  };

  if (inputEl) {
    inputEl.addEventListener("input", () => {
      syncExpandBtnVisibility();
      refreshCharMeta();
      syncArSendState();
    });
    syncExpandBtnVisibility();
    refreshCharMeta();
  }
  window.WorkbenchSelectionComment?.syncComposerComments?.(container, draftKey);
  syncArSendState();

  expandBtnEl?.addEventListener("click", () => {
    const nextExpanded = !state.composerExpanded.has(draftKey);
    if (nextExpanded) state.composerExpanded.add(draftKey);
    else state.composerExpanded.delete(draftKey);
    boxEl?.classList.toggle("is-expanded", nextExpanded);
    expandBtnEl.innerHTML = nextExpanded ? SVG.shrink : SVG.expand;
    expandBtnEl.title = nextExpanded ? "收起输入框" : "展开多行编辑";
    autoResizeTextarea(inputEl);
    syncExpandBtnVisibility();
    inputEl?.focus();
  });

  // Delegated collapsible prose & mobile message action toggles (aligned with renderCollabChatPane)
  const timelineScroller = container.querySelector("[data-timeline-scroll]");
  const closeOpenMsgActions = (exceptRow = null) => {
    container.querySelectorAll(".gc-row.actions-open").forEach((row) => {
      if (exceptRow && row === exceptRow) return;
      row.classList.remove("actions-open");
      row.querySelector("[data-toggle-msg-actions]")?.setAttribute("aria-expanded", "false");
    });
  };
  timelineScroller?.addEventListener("click", (ev) => {
    const target = ev?.target && typeof ev.target.closest === "function" ? ev.target : null;
    if (!target) return;
    const msgMoreBtn = target.closest("[data-toggle-msg-actions]");
    if (msgMoreBtn) {
      ev.stopPropagation();
      const row = msgMoreBtn.closest(".gc-row");
      if (!row) return;
      const willOpen = !row.classList.contains("actions-open");
      closeOpenMsgActions(row);
      row.classList.toggle("actions-open", willOpen);
      msgMoreBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
      return;
    }
    if (target.closest(".gc-hover-actions .gc-act-btn") || !target.closest("[data-toggle-msg-actions], .gc-hover-actions")) {
      closeOpenMsgActions();
    }
    const proseBtn = target.closest("[data-toggle-prose]");
    if (proseBtn) {
      const wrapEl = proseBtn.closest(".gc-prose-wrap");
      if (!wrapEl) return;
      const nextExpanded = wrapEl.classList.contains("is-collapsed");
      setProseWrapExpanded(wrapEl, arProseScopeKey, nextExpanded, { persist: true });
      if (!nextExpanded) {
        const rowEl = wrapEl.closest(".gc-row");
        if (rowEl && timelineScroller && rowEl.getBoundingClientRect().top < timelineScroller.getBoundingClientRect().top) {
          rowEl.scrollIntoView({ block: "nearest" });
        }
      }
    }
  });

  container.querySelectorAll("[data-load-ar-trace]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const eid = btn.getAttribute("data-load-ar-trace");
      const cid = btn.getAttribute("data-trace-cid");
      state.inlineAuditTraceOpen.add(eid);
      renderWorkspace({ force: true });
      await ensureConversationTrace(cid);
    });
  });

  container.querySelector("[data-toggle-split]")?.addEventListener("click", () => toggleSplitView());
  container.querySelector("[data-close-split]")?.addEventListener("click", () => toggleSplitView(false));

  container.querySelectorAll("[data-ar-clear-cooldown]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void clearAutoReplyCooldown(chat.sessionId);
    });
  });

  container.querySelectorAll("[data-ar-toggle-threads]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (state.autoReplyThreadsOpen.has(chat.sessionId)) state.autoReplyThreadsOpen.delete(chat.sessionId);
      else state.autoReplyThreadsOpen.add(chat.sessionId);
      renderWorkspace({ force: true });
    });
  });

  container.querySelector("[data-ar-clear-session]")?.addEventListener("click", async () => {
    if (!confirm(`确定清空会话 ${chat.sessionTitle || chat.sessionId} 的全部上下文线程吗？`)) return;
    try {
      await api(`/api/threads/${encodeURIComponent(chat.sessionId)}`, { method: "DELETE" });
      await loadAutoReplyChats();
      showToast("已清空该会话上下文");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  container.querySelectorAll("[data-ar-del-conv]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const cid = btn.getAttribute("data-ar-del-conv");
      try {
        await api(`/api/threads/${encodeURIComponent(chat.sessionId)}/${encodeURIComponent(cid)}`, { method: "DELETE" });
        await loadAutoReplyChats();
        showToast("已删除该线程");
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  const setDispatchBarOpen = (auditId, open) => {
    const safe = CSS.escape(auditId);
    const bar = container.querySelector(`[data-dispatch-bar="${safe}"]`);
    const trigger = container.querySelector(`[data-ar-open-dispatch="${safe}"]`);
    const row = bar?.closest(".gc-row") || trigger?.closest(".gc-row");
    if (open) state.autoReplyDispatchOpen.add(auditId);
    else state.autoReplyDispatchOpen.delete(auditId);
    bar?.classList.toggle("hidden", !open);
    trigger?.classList.toggle("active", open);
    row?.classList.toggle("has-dispatch-open", open);
    if (open) {
      closeOpenMsgActions();
      const noteInput = bar?.querySelector(`[data-dispatch-note="${safe}"]`);
      setTimeout(() => noteInput?.focus(), 10);
    }
  };

  const submitInlineDispatch = async (auditId, btn) => {
    const noteInput = container.querySelector(`[data-dispatch-note="${CSS.escape(auditId)}"]`);
    const extraInstruction = noteInput?.value?.trim() || "";
    if (btn) {
      btn.disabled = true;
      btn.textContent = "派发中...";
    }
    try {
      await api(`/api/audit/${encodeURIComponent(auditId)}/dispatch`, {
        method: "POST",
        body: JSON.stringify({ extraInstruction, async: true }),
      });
      setDispatchBarOpen(auditId, false);
      showToast("已派发 Agent 处理");
    } catch (err) {
      showToast(`派发失败: ${err.message}`, true);
      if (btn) {
        btn.disabled = false;
        btn.textContent = "确认派发";
      }
    }
  };

  container.querySelectorAll("[data-ar-open-dispatch]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const auditId = btn.getAttribute("data-ar-open-dispatch");
      if (!auditId) return;
      const bar = container.querySelector(`[data-dispatch-bar="${CSS.escape(auditId)}"]`);
      if (!bar) return;
      const willOpen = bar.classList.contains("hidden");
      setDispatchBarOpen(auditId, willOpen);
    });
  });

  container.querySelectorAll("[data-ar-cancel-dispatch]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const auditId = btn.getAttribute("data-ar-cancel-dispatch");
      if (auditId) setDispatchBarOpen(auditId, false);
    });
  });

  container.querySelectorAll("[data-dispatch-note]").forEach((inp) => {
    inp.addEventListener("keydown", (ev) => {
      const auditId = inp.getAttribute("data-dispatch-note");
      if (!auditId) return;
      if (ev.key === "Enter" && !ev.isComposing) {
        ev.preventDefault();
        const submitBtn = container.querySelector(`[data-inline-dispatch="${CSS.escape(auditId)}"]`);
        void submitInlineDispatch(auditId, submitBtn);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        setDispatchBarOpen(auditId, false);
      }
    });
  });

  container.querySelectorAll("[data-inline-dispatch]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const auditId = btn.getAttribute("data-inline-dispatch");
      if (auditId) void submitInlineDispatch(auditId, btn);
    });
  });

  container.querySelectorAll("[data-ar-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.autoReplyComposerMode = btn.getAttribute("data-ar-mode");
      renderWorkspace({ force: true });
    });
  });

  const sendAr = async () => {
    const input = container.querySelector("[data-composer-input]");
    const rawText = input?.value?.trim() || "";
    const scApi = window.WorkbenchSelectionComment;
    const hadComments = Boolean(scApi?.hasDraftComments?.(draftKey));
    if (!rawText && !hadComments) return;
    const btn = container.querySelector("[data-send-ar]");
    if (btn) {
      if (btn.dataset) btn.dataset.sending = "1";
      btn.disabled = true;
    }
    const prevComments =
      hadComments && typeof scApi?.getDraftComments === "function" ? scApi.getDraftComments(draftKey) : [];
    const text =
      hadComments && typeof scApi?.consumeDraftCommentsForSend === "function"
        ? scApi.consumeDraftCommentsForSend(draftKey, rawText)
        : rawText;
    if (!text) {
      if (btn?.dataset) delete btn.dataset.sending;
      syncArSendState();
      return;
    }
    try {
      const mode = state.autoReplyComposerMode;
      const sendPayload = { mode, text, async: mode === "agent" };
      const channelMeta = getAutoReplyChannelMeta(chat);
      if (channelMeta.bindingId) {
        sendPayload.bindingId = channelMeta.bindingId;
      }
      if (channelMeta.isPluginChannel && channelMeta.channel && channelMeta.channel !== "default") {
        sendPayload.channel = channelMeta.channel;
      }
      const res = await api(`/api/autoreply-chats/${encodeURIComponent(chat.sessionId)}/send`, {
        method: "POST",
        body: JSON.stringify(sendPayload),
      });
      if (input) input.value = "";
      state.drafts.set(draftKey, "");
      autoResizeTextarea(input);
      syncExpandBtnVisibility();
      refreshCharMeta();
      if (res.chats) {
        state.autoReplyChats = res.chats;
        renderSidebar();
        renderWorkspace();
      }
      showToast(
        mode === "agent"
          ? "已触发 Agent 生成回复"
          : channelMeta.isPluginChannel
            ? `已通过 ${channelMeta.label || "插件通道"} 发送`
            : "已发送至外部通道",
      );
    } catch (err) {
      if (prevComments.length > 0) {
        scApi?.setDraftComments?.(draftKey, prevComments);
        scApi?.syncComposerComments?.(container, draftKey, { force: true });
      }
      showToast(`发送失败: ${err.message}`, true);
    } finally {
      if (btn?.dataset) delete btn.dataset.sending;
      syncArSendState();
    }
  };

  container.querySelectorAll("[data-ar-escalate-session]").forEach((btn) => {
    btn.addEventListener("click", () => {
      void escalateAutoReplySession(chat);
    });
  });

  container.querySelectorAll("[data-ar-escalate-audit]").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const auditId = btn.getAttribute("data-ar-escalate-audit");
      btn.disabled = true;
      try {
        const res = await api(`/api/autoreply-chats/${encodeURIComponent(chat.sessionId)}/escalate`, {
          method: "POST",
          body: JSON.stringify({
            auditId,
            sessionTitle: chat.sessionTitle,
            chatType: chat.chatType,
            autoReplyOnComplete: false,
          }),
        });
        if (res.chat) {
          upsertChatInState(res.chat);
          navigateTo({ kind: "chat", id: res.chat.id }, { force: true });
          showToast("已将该消息转入协作对话跟进");
        }
      } catch (err) {
        showToast(`转入失败: ${err.message}`, true);
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll("[data-jump-chat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cid = btn.getAttribute("data-jump-chat");
      if (cid) navigateTo({ kind: "chat", id: cid }, { force: true });
    });
  });

  container.querySelector("[data-send-ar]")?.addEventListener("click", sendAr);
  container.querySelector("[data-composer-input]")?.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      sendAr();
    }
  });
}

// ==================== Settings Modal: Audit, Logs, Config ====================

function filteredAuditEntries() {
  const q = state.auditSearch.trim().toLowerCase();
  const BOT_FILTER_REASONS = new Set([
    "bot_sender",
    "bot_triage_pending",
    "bot_llm_new_chat",
    "bot_llm_reuse_chat",
    "bot_llm_reject",
    "bot_triage_error",
    "bot_collab_unavailable",
  ]);
  return state.audit.filter((e) => {
    if (state.auditFilter !== "all") {
      if (state.auditFilter === "bot_sender") {
        if (!BOT_FILTER_REASONS.has(e.reason) && e.triage?.scope !== "bot") return false;
      } else if (e.status !== state.auditFilter && e.reason !== state.auditFilter) {
        return false;
      }
    }
    if (q) {
      const hay = `${e.senderName} ${e.sessionTitle || ""} ${e.sessionId} ${e.text} ${e.reason} ${e.replyText} ${e.channel || ""} ${extractChannelBotName(e)} ${extractChannelBindingId(e)}`.toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

function renderAudit() {
  document.getElementById("auditCountBadge").textContent = String(state.audit.length);
  const listEl = document.getElementById("auditList");
  const items = filteredAuditEntries();
  if (!items.length) {
    listEl.innerHTML = '<div class="empty-state">当前筛选下无记录</div>';
    renderAuditDetail();
    return;
  }

  if (!state.selectedAuditId || !items.some((i) => i.id === state.selectedAuditId)) {
    state.selectedAuditId = items[0].id;
  }

  listEl.innerHTML = items
    .map((e) => {
      const selected = e.id === state.selectedAuditId ? "selected" : "";
      const sessionLabel = e.sessionTitle || e.sessionId;
      const dur = e.timing?.totalMs ? ` · ${fmtDuration(e.timing.totalMs)}` : "";
      const channelMeta = getAutoReplyChannelMeta(e);
      const channelBadgeHtml = channelMeta.isPluginChannel
        ? renderPluginChannelBadge(channelMeta, { variant: "sidebar" })
        : "";
      return `
      <div class="audit-item ${selected}" data-audit-id="${esc(e.id)}">
        <div class="audit-item-top">
          <div style="display:flex;align-items:center;gap:5px;min-width:0;flex:1;">
            <span class="audit-sender truncate">${esc(e.senderName)}</span>
            ${channelBadgeHtml}
          </div>
          <span class="audit-time">${fmtTime(e.receivedAt)}</span>
        </div>
        <div class="audit-preview">${esc(e.cleanText || e.text || e.replyText || "(空文本)")}</div>
        <div class="audit-item-foot">
          <span class="truncate">${esc(sessionLabel)} · ${esc(reasonText(e.reason))}${dur}</span>
          ${statusTag(e)}
        </div>
      </div>`;
    })
    .join("");

  if (!listEl.dataset.auditClickBound) {
    listEl.dataset.auditClickBound = "1";
    listEl.addEventListener("click", (ev) => {
      const itemEl = ev.target instanceof Element ? ev.target.closest("[data-audit-id]") : null;
      if (!itemEl) return;
      const nextId = itemEl.getAttribute("data-audit-id");
      if (!nextId || nextId === state.selectedAuditId) return;
      state.selectedAuditId = nextId;
      listEl.querySelector(".audit-item.selected")?.classList.remove("selected");
      itemEl.classList.add("selected");
      renderAuditDetail();
    });
  }

  renderAuditDetail();
}

function renderAuditDetail() {
  const detailEl = document.getElementById("auditDetail");
  const entry = state.audit.find((e) => e.id === state.selectedAuditId);
  if (!entry) {
    detailEl.innerHTML = '<div class="empty-state">选择左侧消息查看路由详情、原始 JSON 或手动派发</div>';
    return;
  }

  const canDispatch = entry.status !== "processing" && Boolean(entry.sessionId);
  const quotesHtml = (entry.quotes || [])
    .map((q) => `<div class="quote-box">${esc(q.fromName || q.fromId)}: ${esc(q.text)}</div>`)
    .join("");

  const routingHtml = entry.routing
    ? `<div class="detail-section">
         <div class="detail-title">对话路由与耗时</div>
         <div>
           <span class="tag">${esc(entry.routing.action)}</span>
           <span style="margin-left:6px">${esc(entry.routing.reason)}</span>
         </div>
         <div class="mono muted" style="margin-top:5px">conversationId: ${esc(entry.routing.conversationId || "-")}</div>
         ${
           entry.timing
             ? `<div class="mono muted" style="margin-top:3px">route=${entry.timing.routeMs}ms · agent=${entry.timing.agentMs}ms · total=${entry.timing.totalMs}ms · warm=${entry.timing.warmHit}</div>`
             : ""
         }
       </div>`
    : "";

  const isBotTriage = entry.triage?.scope === "bot";
  const triageHtml = entry.triage
    ? `<div class="detail-section">
         <div class="detail-title">${
           isBotTriage
             ? "机器人快速模型分析与协作群路由"
             : entry.chatType === "dm"
               ? "私聊快速模型分析"
               : "置顶群快速模型分析"
         }</div>
         <div>
           ${
             entry.triage.error
               ? `<span class="tag tag-amber">${isBotTriage ? "模型异常已忽略" : "模型异常已回退"}</span> <span style="margin-left:6px">${esc(entry.triage.error)}</span>`
               : isBotTriage
                 ? `<span class="tag ${entry.triage.shouldAccept ? "tag-green" : "tag-amber"}">${
                     entry.triage.shouldAccept
                       ? entry.triage.collabAction === "reuse"
                         ? "复用已有协作群"
                         : "新建协作群"
                       : "忽略机器人消息"
                   }</span>
                    <span style="margin-left:6px">${esc(entry.triage.reason || "")}</span>`
                 : `<span class="tag ${entry.triage.shouldReply ? "tag-green" : "tag-amber"}">${entry.triage.shouldReply ? "建议回复" : "无需回复"}</span>
                    <span style="margin-left:6px">${esc(entry.triage.reason || "")}</span>`
           }
         </div>
         ${
           isBotTriage && entry.triage.taskSummary
             ? `<div class="muted" style="margin-top:5px;font-size:12px">任务摘要：${esc(entry.triage.taskSummary)}</div>`
             : ""
         }
         ${
           entry.triage.model
             ? `<div class="mono muted" style="margin-top:4px">model=${esc(entry.triage.model)} · elapsed=${entry.triage.elapsedMs || 0}ms · warm=${Boolean(entry.triage.warmHit)}</div>`
             : ""
         }
       </div>`
    : "";

  const workLogHtml =
    Array.isArray(entry.workLog) && entry.workLog.length
      ? `<div class="detail-section">
           <div class="detail-title">思考过程与工具调用</div>
           ${renderWorkLogGroup(entry.workLog, { groupId: `audit:${entry.id}` })}
         </div>`
      : "";

  const replyHtml = entry.replyText
    ? `<div class="detail-section">
         <div class="detail-title">回复内容</div>
         <div class="detail-body">${esc(entry.replyText)}</div>
       </div>`
    : "";

  const errHtml = entry.error
    ? `<div class="detail-section" style="background:var(--red-soft);border-color:rgba(251,65,74,0.35)">
         <div class="detail-title" style="color:var(--red-fg)">错误信息</div>
         <div class="detail-body" style="color:var(--red-fg)">${esc(entry.error)}</div>
       </div>`
    : "";

  const dispatchBox = canDispatch
    ? `<div class="dispatch-box">
         <div class="detail-title" style="margin-bottom:0">
           ${entry.status === "replied" ? "再次手动派发回复" : "手动派发 Agent 回复"}
         </div>
         <div class="dispatch-row">
           <input type="text" id="dispatchNoteInput" class="input" placeholder="可选补充指示..." />
           <button type="button" class="btn btn-primary btn-sm" id="btnDispatchNow">派发</button>
         </div>
       </div>`
    : "";

  const entryChannelMeta = getAutoReplyChannelMeta(entry);
  const channelMetaLine = entryChannelMeta.isPluginChannel
    ? `<div>通道: ${esc(entryChannelMeta.channel)}${entryChannelMeta.botName ? ` · 机器人: ${esc(entryChannelMeta.botName)}` : ""}${entryChannelMeta.bindingId ? ` · bindingId: ${esc(entryChannelMeta.bindingId)}` : ""}</div>`
    : entry.channel
      ? `<div>通道: ${esc(entry.channel)}</div>`
      : "";

  detailEl.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:10px;">
      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;min-width:0;">
        <strong style="font-size:13.5px">${esc(entry.senderName)}</strong>
        <span class="muted mono">${esc(entry.senderId || "")}</span>
        ${entry.senderType ? `<span class="tag">${esc(entry.senderType)}</span>` : ""}
        ${entryChannelMeta.isPluginChannel ? renderPluginChannelBadge(entryChannelMeta) : ""}
      </div>
      <div class="inline-actions">
        ${entry.escalatedChatId ? `<button type="button" class="btn btn-primary btn-xs" id="btnAuditJumpCollab">打开关联协作对话 →</button>` : ""}
        ${entry.sessionId ? `<button type="button" class="btn btn-secondary btn-xs" id="btnAuditJumpSession">打开会话</button>` : ""}
        ${statusTag(entry)}
      </div>
    </div>

    <div class="detail-section">
      <div class="detail-title">元数据</div>
      <div class="mono" style="font-size:11.2px;display:flex;flex-direction:column;gap:3px;">
        <div>会话: ${esc(entry.sessionTitle ? `${entry.sessionTitle} (${entry.sessionId})` : entry.sessionId)}</div>
        ${channelMetaLine}
        <div>时间: ${fmtDateTime(entry.receivedAt)} · 消息 ID: ${esc(entry.msgId || "-")}</div>
        <div>判定: ${esc(reasonText(entry.reason))} (${esc(entry.reason)})</div>
      </div>
    </div>

    <div class="detail-section">
      <div class="detail-title">消息正文</div>
      ${quotesHtml}
      <div class="detail-body">${esc(entry.text || "(无文本内容)")}</div>
    </div>

    ${dispatchBox}
    ${triageHtml}
    ${routingHtml}
    ${workLogHtml}
    ${replyHtml}
    ${errHtml}

    <details data-audit-raw-details>
      <summary>完整原始消息 JSON</summary>
      <pre class="json-view" data-audit-raw-json></pre>
    </details>
  `;

  const rawDetailsEl = detailEl.querySelector("[data-audit-raw-details]");
  const rawPreEl = detailEl.querySelector("[data-audit-raw-json]");
  if (rawDetailsEl && rawPreEl) {
    rawDetailsEl.addEventListener("toggle", () => {
      if (rawDetailsEl.open && !rawPreEl.dataset.rendered) {
        rawPreEl.dataset.rendered = "1";
        rawPreEl.textContent = JSON.stringify(entry.raw || entry, null, 2);
      }
    });
  }

  bindWorkLogInteractions(detailEl);

  document.getElementById("btnAuditJumpCollab")?.addEventListener("click", () => {
    closeModal("settingsModal");
    navigateTo({ kind: "chat", id: entry.escalatedChatId }, { force: true });
  });

  document.getElementById("btnAuditJumpSession")?.addEventListener("click", () => {
    closeModal("settingsModal");
    navigateTo({ kind: "autoreply", id: entry.sessionId }, { force: true });
  });

  const btn = document.getElementById("btnDispatchNow");
  if (btn) {
    btn.addEventListener("click", async () => {
      const note = document.getElementById("dispatchNoteInput")?.value || "";
      btn.disabled = true;
      btn.textContent = "派发中...";
      try {
        await api(`/api/audit/${encodeURIComponent(entry.id)}/dispatch`, {
          method: "POST",
          body: JSON.stringify({ extraInstruction: note, async: true }),
        });
        showToast("已派发 Agent 处理");
      } catch (err) {
        showToast(`派发失败: ${err.message}`, true);
        btn.disabled = false;
        btn.textContent = "派发";
      }
    });
  }
}

let _logConsoleDirty = false;

function _createLogLineNode(entry) {
  const line = document.createElement("div");
  if (entry.level === "warn") line.className = "log-line-warn";
  else if (entry.level === "error") line.className = "log-line-error";
  line.textContent = `[${fmtTime(entry.ts)}] ${entry.message}`;
  return line;
}

function hydrateLogConsoleFromState() {
  const el = document.getElementById("logConsole");
  if (!el) return;
  if (!_logConsoleDirty && el.childNodes.length === state.logs.length) return;
  _logConsoleDirty = false;
  const frag = document.createDocumentFragment();
  for (let i = 0; i < state.logs.length; i++) {
    frag.appendChild(_createLogLineNode(state.logs[i]));
  }
  el.textContent = "";
  el.appendChild(frag);
  if (document.getElementById("chkAutoScroll")?.checked) {
    el.scrollTop = el.scrollHeight;
  }
}

function appendLog(entry) {
  state.logs.push(entry);
  if (state.logs.length > 300) state.logs.shift();
  if (!state.settingsOpen || state.settingsTab !== "logs") {
    _logConsoleDirty = true;
    return;
  }
  const el = document.getElementById("logConsole");
  if (!el) return;
  if (_logConsoleDirty) {
    hydrateLogConsoleFromState();
    return;
  }
  el.appendChild(_createLogLineNode(entry));
  while (el.childNodes.length > 300) el.removeChild(el.firstChild);
  if (document.getElementById("chkAutoScroll")?.checked) {
    el.scrollTop = el.scrollHeight;
  }
}

function linesToArray(str) {
  return String(str || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

function fillConfigForm(cfg) {
  if (cfg?.providers?.defaultProvider && !state.defaultProvider && typeof normalizeCliProviderId === "function") {
    state.defaultProvider = normalizeCliProviderId(cfg.providers.defaultProvider);
  }
  if (typeof syncSettingsModelSuggestions === "function") syncSettingsModelSuggestions();
  if (typeof renderSettingsCliProvidersSection === "function") renderSettingsCliProvidersSection();
  if (!cfg) return;
  document.getElementById("cfgAllowAll").checked = Boolean(cfg.allowAllSessions);
  const groupOnlyMrEl = document.getElementById("cfgGroupOnlyMrReview");
  if (groupOnlyMrEl) groupOnlyMrEl.checked = cfg.groupOnlyMrReview ?? true;
  document.getElementById("cfgIgnoreBots").checked = cfg.ignoreBotSenders ?? true;
  document.getElementById("cfgAllowSelfChat").checked = Boolean(cfg.allowSelfChat);
  document.getElementById("cfgTriggerAtAll").checked = Boolean(cfg.triggerOnMentionAll);
  document.getElementById("cfgAllowedSessions").value = (cfg.allowedSessions || []).join("\n");

  const hg = cfg.humanMessageGuard || {};
  document.getElementById("cfgHumanGuardEnabled").checked = hg.enabled ?? true;
  document.getElementById("cfgDmCooldown").value = hg.dmCooldownMinutes ?? 15;
  document.getElementById("cfgGroupCooldown").value = hg.groupCooldownMinutes ?? 5;
  document.getElementById("cfgAllowReplyHumanSessions").value = (hg.allowReplyToHumanSessions || []).join("\n");
  document.getElementById("cfgDelegationPatterns").value = (hg.delegationPatterns || []).join("\n");

  const tf = cfg.topicFilter || {};
  document.getElementById("cfgTopicEnabled").checked = Boolean(tf.enabled);
  document.getElementById("cfgTopicFollowup").checked = tf.allowActiveThreadFollowup ?? true;
  document.getElementById("cfgTopicFollowupMin").value = tf.followupWindowMinutes ?? 10;
  document.getElementById("cfgTopicPatterns").value = (tf.patterns || []).join("\n");

  const pgt = cfg.pinnedGroupTriage || {};
  document.getElementById("cfgPinnedTriageEnabled").checked = Boolean(pgt.enabled);
  document.getElementById("cfgDmTriageEnabled").checked =
    pgt.includeDm !== undefined ? Boolean(pgt.includeDm) : Boolean(pgt.enabled);
  document.getElementById("cfgPinnedTriageFallback").checked = pgt.fallbackToTopicFilter ?? true;
  document.getElementById("cfgPinnedTriageModel").value = pgt.model || "";
  document.getElementById("cfgPinnedTriageCriteria").value = pgt.criteria || "";

  const bt = cfg.botMessageTriage || {};
  document.getElementById("cfgBotTriageEnabled").checked =
    bt.enabled !== undefined ? Boolean(bt.enabled) : Boolean(pgt.enabled);
  document.getElementById("cfgBotTriageAutoReply").checked = Boolean(bt.autoReplyOnComplete ?? false);
  document.getElementById("cfgBotTriageCriteria").value = bt.criteria || "";

  const ag = cfg.agent || {};
  const rt = cfg.conversationRouting || {};
  const rp = cfg.reply || {};
  document.getElementById("cfgModel").value = ag.model || "";
  document.getElementById("cfgRouterModel").value = rt.routerModel || "gemini-2.5-flash";
  document.getElementById("cfgRoutingMode").value = rt.mode || "auto";
  document.getElementById("cfgMaxTurns").value = rt.maxTurnsPerConversation ?? 12;
  document.getElementById("cfgIdleTimeout").value = rt.idleTimeoutMinutes ?? 60;
  document.getElementById("cfgMaxWarm").value = ag.maxWarmSessions ?? 4;
  document.getElementById("cfgFastHeuristic").checked = rt.fastHeuristic ?? true;
  document.getElementById("cfgWarmPool").checked = ag.useWarmPool ?? true;
  document.getElementById("cfgQuoteGroup").checked = rp.quoteInGroup ?? true;
  document.getElementById("cfgReplyMarkdown").checked = Boolean(rp.markdown);
  document.getElementById("cfgCwd").value = ag.cwd || "";
  document.getElementById("cfgExtraArgs").value = (ag.extraArgs || []).join("\n");
  document.getElementById("cfgSystemPrompt").value = ag.systemPrompt || "";

  const mr = cfg.mrReview || {};
  document.getElementById("cfgMrModel").value = mr.model || "gemini-2.5-pro";
  document.getElementById("cfgMrGroup").value = mr.defaultGroupSessionId || "";
  document.getElementById("cfgMrAutoAttachDispatcher").checked = mr.autoAttachFromDispatcher ?? true;
  document.getElementById("cfgMrAutoRequestInitial").checked = mr.autoRequestInitialReview ?? false;
  document.getElementById("cfgMrAutoMerge").checked = mr.defaultAutoMerge ?? true;
  document.getElementById("cfgMrNotifySelfDm").checked = mr.notifySelfDm ?? true;
  document.getElementById("cfgMrReviewers").value = (mr.reviewers || [])
    .map((r) => {
      const uid = extractReviewerUserId(r);
      return r?.name && uid ? `${r.name}=${uid}` : "";
    })
    .filter(Boolean)
    .join("\n");
  document.getElementById("cfgMrRepoMap").value = Object.entries(mr.repoMap || {})
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");

  const cc = cfg.collab || cfg.orchestrator || {};
  document.getElementById("cfgMasterModel").value = cc.moderatorModel || cc.model || "";
  document.getElementById("cfgSubtaskModel").value = cc.roleModel || cc.subtaskModel || "";
  document.getElementById("cfgMasterCwd").value = cc.defaultCwd || cc.cwd || "";
  const scaleEnEl = document.getElementById("cfgDynamicScalingEnabled");
  if (scaleEnEl) scaleEnEl.checked = cc.dynamicScalingEnabled ?? true;
  const maxDevEl = document.getElementById("cfgMaxDevInstances");
  if (maxDevEl) maxDevEl.value = cc.maxDevInstances ?? 4;
  const maxQaEl = document.getElementById("cfgMaxQaInstances");
  if (maxQaEl) maxQaEl.value = cc.maxQaInstances ?? 3;
  const maxDynEl = document.getElementById("cfgMaxTotalDynamicMembers");
  if (maxDynEl) maxDynEl.value = cc.maxTotalDynamicMembers ?? 8;
  const autoResumeEl = document.getElementById("cfgCollabAutoResumeOnStartup");
  if (autoResumeEl) autoResumeEl.checked = cc.autoResumeOnStartup ?? true;
  const maxResumeEl = document.getElementById("cfgCollabMaxAutoResumeAttempts");
  if (maxResumeEl) maxResumeEl.value = cc.maxAutoResumeAttempts ?? 2;

  const mem = cfg.memory || {};
  const setChecked = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(val);
  };
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val;
  };
  setChecked("cfgMemoryEnabled", mem.enabled ?? true);
  setChecked("cfgMemoryAutoArchive", mem.autoDistillOnArchive ?? true);
  setChecked("cfgMemoryAutoMrMerged", mem.autoDistillOnMrMerged ?? true);
  setChecked("cfgMemoryAutoBatchDone", mem.autoDistillOnBatchDone ?? false);
  setChecked("cfgMemoryInjectAutoReply", mem.injectIntoAutoReply ?? false);
  setVal("cfgMemoryActivationMode", mem.activationMode || "auto_high_confidence");
  setVal("cfgMemoryDistillModel", mem.distillModel ?? "gemini-2.5-flash");
  setVal("cfgMemoryIdleMinutes", mem.autoDistillOnIdleMinutes ?? 0);
  setVal("cfgMemoryMaxInjected", mem.maxInjectedMemories ?? 4);
  setVal("cfgMemoryMaxWorkflowIndex", mem.maxInjectedWorkflowIndex ?? 3);
  setVal("cfgMemoryMaxChars", mem.maxInjectedChars ?? 1800);
  setVal("cfgMemoryMinDelta", mem.minDeltaMessages ?? 8);
  setVal("cfgMemoryMinRelevanceScore", mem.minRelevanceScore ?? 0.55);

  syncPluginUiConfig(cfg);
  window.WorkbenchVoiceInput?.syncUi?.();
  document.getElementById("cfgRawJson").value = JSON.stringify(cfg, null, 2);
}

function readConfigFromForm() {
  if (state.rawJsonMode) {
    return JSON.parse(document.getElementById("cfgRawJson").value);
  }
  const base = JSON.parse(JSON.stringify(state.config || {}));
  base.allowAllSessions = document.getElementById("cfgAllowAll").checked;
  const groupOnlyMrEl = document.getElementById("cfgGroupOnlyMrReview");
  if (groupOnlyMrEl) base.groupOnlyMrReview = groupOnlyMrEl.checked;
  base.ignoreBotSenders = document.getElementById("cfgIgnoreBots").checked;
  base.allowSelfChat = document.getElementById("cfgAllowSelfChat").checked;
  base.triggerOnMentionAll = document.getElementById("cfgTriggerAtAll").checked;
  base.allowedSessions = linesToArray(document.getElementById("cfgAllowedSessions").value);

  base.humanMessageGuard = {
    ...(base.humanMessageGuard || {}),
    enabled: document.getElementById("cfgHumanGuardEnabled").checked,
    dmCooldownMinutes: Number(document.getElementById("cfgDmCooldown").value || 0),
    groupCooldownMinutes: Number(document.getElementById("cfgGroupCooldown").value || 0),
    allowReplyToHumanSessions: linesToArray(document.getElementById("cfgAllowReplyHumanSessions").value),
    delegationPatterns: linesToArray(document.getElementById("cfgDelegationPatterns").value),
  };

  base.topicFilter = {
    ...(base.topicFilter || {}),
    enabled: document.getElementById("cfgTopicEnabled").checked,
    allowActiveThreadFollowup: document.getElementById("cfgTopicFollowup").checked,
    followupWindowMinutes: Number(document.getElementById("cfgTopicFollowupMin").value || 10),
    patterns: linesToArray(document.getElementById("cfgTopicPatterns").value),
  };

  base.pinnedGroupTriage = {
    ...(base.pinnedGroupTriage || {}),
    enabled: document.getElementById("cfgPinnedTriageEnabled").checked,
    includeDm: document.getElementById("cfgDmTriageEnabled").checked,
    fallbackToTopicFilter: document.getElementById("cfgPinnedTriageFallback").checked,
    model: document.getElementById("cfgPinnedTriageModel").value.trim(),
    criteria: document.getElementById("cfgPinnedTriageCriteria").value.trim(),
  };

  base.botMessageTriage = {
    ...(base.botMessageTriage || {}),
    enabled: document.getElementById("cfgBotTriageEnabled").checked,
    autoReplyOnComplete: document.getElementById("cfgBotTriageAutoReply").checked,
    criteria: document.getElementById("cfgBotTriageCriteria").value.trim(),
  };

  base.agent = {
    ...(base.agent || {}),
    model: document.getElementById("cfgModel").value.trim(),
    maxWarmSessions: Number(document.getElementById("cfgMaxWarm").value || 4),
    useWarmPool: document.getElementById("cfgWarmPool").checked,
    cwd: document.getElementById("cfgCwd").value.trim(),
    extraArgs: linesToArray(document.getElementById("cfgExtraArgs").value),
    systemPrompt: document.getElementById("cfgSystemPrompt").value,
  };

  base.conversationRouting = {
    ...(base.conversationRouting || {}),
    mode: document.getElementById("cfgRoutingMode").value,
    routerModel: document.getElementById("cfgRouterModel").value.trim(),
    maxTurnsPerConversation: Number(document.getElementById("cfgMaxTurns").value || 12),
    idleTimeoutMinutes: Number(document.getElementById("cfgIdleTimeout").value || 60),
    fastHeuristic: document.getElementById("cfgFastHeuristic").checked,
  };

  base.reply = {
    ...(base.reply || {}),
    quoteInGroup: document.getElementById("cfgQuoteGroup").checked,
    markdown: document.getElementById("cfgReplyMarkdown").checked,
  };

  const parsedReviewers = linesToArray(document.getElementById("cfgMrReviewers").value)
    .map((line) => {
      const idx = line.indexOf("=");
      if (idx <= 0) return null;
      return { name: line.slice(0, idx).trim(), userId: line.slice(idx + 1).trim() };
    })
    .filter((r) => r && r.name && r.userId);

  const parsedRepoMap = {};
  for (const line of linesToArray(document.getElementById("cfgMrRepoMap").value)) {
    const idx = line.indexOf("=");
    if (idx > 0) {
      parsedRepoMap[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }

  base.mrReview = {
    ...(base.mrReview || {}),
    model: document.getElementById("cfgMrModel").value.trim() || "gemini-2.5-pro",
    defaultGroupSessionId: document.getElementById("cfgMrGroup").value.trim(),
    autoAttachFromDispatcher: document.getElementById("cfgMrAutoAttachDispatcher").checked,
    autoRequestInitialReview: document.getElementById("cfgMrAutoRequestInitial").checked,
    defaultAutoMerge: document.getElementById("cfgMrAutoMerge").checked,
    notifySelfDm: document.getElementById("cfgMrNotifySelfDm").checked,
    ...(parsedReviewers.length > 0 ? { reviewers: parsedReviewers } : {}),
    repoMap: parsedRepoMap,
  };
  delete base.mrReview.maxConcurrency;

  const clampInt = (raw, fallback, min, max) => {
    if (raw === "" || raw === null || raw === undefined || String(raw).trim() === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : fallback;
  };
  const clampFloat = (raw, fallback, min, max) => {
    if (raw === "" || raw === null || raw === undefined || String(raw).trim() === "") return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n * 100) / 100)) : fallback;
  };
  base.collab = {
    ...(base.collab || {}),
    moderatorModel: document.getElementById("cfgMasterModel").value.trim(),
    roleModel: document.getElementById("cfgSubtaskModel").value.trim(),
    defaultCwd: document.getElementById("cfgMasterCwd").value.trim(),
    dynamicScalingEnabled: document.getElementById("cfgDynamicScalingEnabled")?.checked ?? true,
    maxDevInstances: clampInt(document.getElementById("cfgMaxDevInstances")?.value, 4, 1, 8),
    maxQaInstances: clampInt(document.getElementById("cfgMaxQaInstances")?.value, 3, 1, 6),
    maxTotalDynamicMembers: clampInt(document.getElementById("cfgMaxTotalDynamicMembers")?.value, 8, 1, 16),
    autoResumeOnStartup: document.getElementById("cfgCollabAutoResumeOnStartup")?.checked ?? true,
    maxAutoResumeAttempts: clampInt(document.getElementById("cfgCollabMaxAutoResumeAttempts")?.value, 2, 1, 5),
  };
  delete base.collab.autoHandoffCap;

  base.memory = {
    ...(base.memory || {}),
    enabled: document.getElementById("cfgMemoryEnabled")?.checked ?? true,
    autoDistillOnArchive: document.getElementById("cfgMemoryAutoArchive")?.checked ?? true,
    autoDistillOnMrMerged: document.getElementById("cfgMemoryAutoMrMerged")?.checked ?? true,
    autoDistillOnBatchDone: document.getElementById("cfgMemoryAutoBatchDone")?.checked ?? false,
    injectIntoAutoReply: document.getElementById("cfgMemoryInjectAutoReply")?.checked ?? false,
    activationMode: document.getElementById("cfgMemoryActivationMode")?.value || "auto_high_confidence",
    distillModel: document.getElementById("cfgMemoryDistillModel")?.value?.trim() || "gemini-2.5-flash",
    autoDistillOnIdleMinutes: clampInt(document.getElementById("cfgMemoryIdleMinutes")?.value, 0, 0, 1440),
    maxInjectedMemories: clampInt(document.getElementById("cfgMemoryMaxInjected")?.value, 4, 1, 15),
    maxInjectedWorkflowIndex: clampInt(document.getElementById("cfgMemoryMaxWorkflowIndex")?.value, 3, 0, 20),
    maxInjectedChars: clampInt(document.getElementById("cfgMemoryMaxChars")?.value, 1800, 400, 12000),
    minDeltaMessages: clampInt(document.getElementById("cfgMemoryMinDelta")?.value, 8, 2, 50),
    minRelevanceScore: clampFloat(document.getElementById("cfgMemoryMinRelevanceScore")?.value, 0.55, 0, 3),
  };

  // Preserve local CLI providers config slice verbatim (managed via /api/providers/* actions)
  if (state.config?.providers && typeof state.config.providers === "object") {
    base.providers = JSON.parse(JSON.stringify(state.config.providers));
  }

  // Preserve plugin-owned config slices verbatim while stripping transient client-only token flags
  for (const item of getPluginNavItems()) {
    const key = String(item?.statusKey || "").trim();
    if (key && base[key] && typeof base[key] === "object" && !Array.isArray(base[key])) {
      const preserved = { ...base[key] };
      delete preserved.hasToken;
      delete preserved.clearToken;
      base[key] = preserved;
    }
  }

  return base;
}

function cleanupRemovedChatState(chatId) {
  if (!chatId) return;
  window.AgentWorkbench?.onChatRemoved?.(chatId);
  state.chatRecoveryActionInFlight.delete(chatId);
  state.chatMemberFilter.delete(chatId);
  state.chatEditingMember.delete(chatId);
  state.chatRoleUnread?.delete?.(chatId);
  state.chatReplyTo.delete(chatId);
  state.chatSelectedMentions.delete(chatId);
  state.chatWorkerExpandState.delete(chatId);
  state.chatLongMsgExpandState.delete(chatId);
  state.chatSystemGroupExpandState.delete(chatId);
  state.chatSystemPillExpandState.delete(chatId);
  state.liveBarExpanded.delete(chatId);
  state.chatComposerCtrls.delete(chatId);

  const draftKey = `chat:${chatId}`;
  state.drafts.delete(draftKey);
  state.draftAttachments.delete(draftKey);
  window.WorkbenchSelectionComment?.clearDraftComments?.(draftKey);
  state.inputHistory.delete(draftKey);
  state.inputHistoryCursor.delete(draftKey);
  state.composerExpanded.delete(draftKey);
  state.timelineScrollState?.delete?.(`primary:${draftKey}`);
  state.timelineScrollState?.delete?.(`secondary:${draftKey}`);

  const memberPrefix = `${chatId}:`;
  for (const k of state.liveStepsCollapsed || []) {
    if (String(k).startsWith(memberPrefix)) state.liveStepsCollapsed.delete(k);
  }
  for (const k of state.drawerStepsExpanded) {
    if (String(k).startsWith(memberPrefix)) state.drawerStepsExpanded.delete(k);
  }
  for (const k of state.liveLastPercent.keys()) {
    if (String(k).startsWith(memberPrefix)) state.liveLastPercent.delete(k);
  }

  const wlPrefixes = [`chat:${chatId}:`, `live:chat:${chatId}:`];
  for (const p of wlPrefixes) {
    for (const k of state.workGroupState.keys()) {
      if (String(k).startsWith(p)) state.workGroupState.delete(k);
    }
    for (const k of state.workRowState.keys()) {
      if (String(k).startsWith(p)) state.workRowState.delete(k);
    }
    if (typeof purgeWorkLogLazyCachesForPrefix === "function") {
      purgeWorkLogLazyCachesForPrefix(p);
    }
  }
  if (typeof purgeWorkerCardLazyCacheForChat === "function") {
    purgeWorkerCardLazyCacheForChat(chatId);
  }
  if (typeof _chatHydrateErrors !== "undefined") _chatHydrateErrors.delete(chatId);
  if (state.openQueuePopover?.chatId === chatId) {
    closeQueuePopover();
  }
  if (state.inlineRename?.chatId === chatId) {
    cancelSidebarInlineRename({ rerender: false });
  }
  const openCtx = window.WorkbenchSidebarContextMenu?.getTarget?.();
  if (openCtx?.kind === "chat" && openCtx.id === chatId) {
    window.WorkbenchSidebarContextMenu?.close?.({ restoreFocus: false });
  }
  window.WorkbenchAskUserQuestion?.clearChatDrafts?.(chatId);
  window.WorkbenchBrowserWatchUI?.clearChat?.(chatId);
}

function syncLocalChatCachedWatches(chatId, watches) {
  const cid = String(chatId || "").trim();
  if (!cid || !Array.isArray(watches)) return;
  const cloneWatches = () => watches.map((w) => (w && typeof w === "object" ? { ...w } : w));
  if (Array.isArray(state.chats)) {
    for (const item of state.chats) {
      if (item && item.id === cid) {
        item.activeBrowserWatches = cloneWatches();
      }
    }
  }
  if (typeof _uiFlushState !== "undefined" && _uiFlushState?.workbenchChats?.has?.(cid)) {
    const pendingChat = _uiFlushState.workbenchChats.get(cid);
    if (pendingChat && pendingChat.id === cid) {
      pendingChat.activeBrowserWatches = cloneWatches();
    }
  }
}

function syncBrowserWatchesFromChat(chat, { refreshUi = true } = {}) {
  if (!chat || !chat.id || !Array.isArray(chat.activeBrowserWatches)) return;
  window.WorkbenchBrowserWatchUI?.setWatches?.(chat.id, chat.activeBrowserWatches);
  if (refreshUi && state.activeView?.kind === "chat" && state.activeView.id === chat.id && !state.splitView) {
    window.AgentWorkbench?.refreshBrowserWatchUi?.(chat.id);
  }
}

function syncBrowserWatchesFromChatList(chats) {
  if (!Array.isArray(chats) || !chats.length) return;
  for (const c of chats) {
    syncBrowserWatchesFromChat(c, { refreshUi: false });
  }
  if (state.activeView?.kind === "chat" && !state.splitView) {
    window.AgentWorkbench?.refreshBrowserWatchUi?.(state.activeView.id);
  }
}

function upsertChatInState(chat, { defer = false } = {}) {
  if (!chat || !chat.id) return;
  syncBrowserWatchesFromChat(chat, { refreshUi: true });
  if (!chat._summary && typeof _chatHydrateErrors !== "undefined") {
    _chatHydrateErrors.delete(chat.id);
  }
  const idx = state.chats.findIndex((c) => c.id === chat.id);
  if (idx >= 0) {
    const prev = state.chats[idx];
    // Never overwrite an already-hydrated chat with a stale summary of identical updatedAt
    if (chat._summary && prev && !prev._summary && (prev.updatedAt || 0) === (chat.updatedAt || 0)) {
      state.chats[idx] = { ...prev, ...chat, _summary: false, timeline: prev.timeline };
    } else {
      state.chats[idx] = chat;
    }
  } else {
    state.chats.unshift(chat);
  }
  state.chats.sort(compareCollabChatsDesc);
  if (defer && typeof scheduleUiFlush === "function") {
    scheduleUiFlush({ sidebar: true, workspace: true, workbenchChat: state.chats.find((c) => c.id === chat.id) || chat });
  } else {
    renderSidebar();
    renderWorkspace();
    const isActive = state.activeView?.kind === "chat" && state.activeView.id === chat.id;
    if (!isActive || state.splitView) {
      window.AgentWorkbench?.onChatUpdated?.(chat);
    }
  }
  if (
    state.manualInterruptModalChatId === chat.id &&
    !document.getElementById("manualInterruptModal")?.classList.contains("hidden")
  ) {
    renderManualInterruptModalList(chat);
  }
}

function populateReviewerSelect() {
  const sel = document.getElementById("inviteMrReviewer");
  if (!sel) return;
  const reviewers = state.config?.mrReview?.reviewers || [];
  const prev = sel.value;
  sel.innerHTML =
    `<option value="">等待自动分配</option>` +
    reviewers
      .map((r) => {
        const uid = extractReviewerUserId(r);
        return uid ? `<option value="${esc(uid)}">${esc(r.name || uid)} (${esc(uid)})</option>` : "";
      })
      .filter(Boolean)
      .join("");
  if (prev) sel.value = prev;
}

function syncInviteRoleModalFields(role) {
  state.inviteRoleModalRole = role;
  document.querySelectorAll("#inviteRoleTabs [data-invite-role]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-invite-role") === role);
  });
  const isMr = role === "mr_review";
  const isCustom = role === "custom";
  const mrMode = document.getElementById("inviteMrMode")?.value || "peer_review";
  const isMrGateway = isMr && mrMode === "author_gateway";
  document.getElementById("inviteAgyFields")?.classList.toggle("hidden", isMrGateway);
  document.getElementById("inviteMrFields")?.classList.toggle("hidden", !isMr);
  document.getElementById("inviteMrGatewayOnlyFields")?.classList.toggle("hidden", !isMrGateway);
  document.getElementById("inviteSpecialtyWrap")?.classList.toggle("hidden", isMr);
  document.getElementById("inviteIsolateWorktreeWrap")?.classList.toggle("hidden", isMr || isCustom);
  document.getElementById("inviteCustomPromptWrap")?.classList.toggle("hidden", !isCustom);
  const mrUrlLabel = document.getElementById("inviteMrUrlLabel");
  if (mrUrlLabel) {
    mrUrlLabel.textContent = isMrGateway
      ? "MR 链接（必填）"
      : "MR 链接（可选，留空可在下方任务说明中提供）";
  }
}

async function loadProvidersCatalog({ force = false } = {}) {
  if (!force && Array.isArray(state.providers) && state.providers.length > 0) {
    return state.providers;
  }
  await loadModelsAndProvidersCatalog({ force });
  return state.providers;
}

function populateInviteRoleProviderSelect({ preferDefault = false } = {}) {
  const sel = document.getElementById("inviteRoleProvider");
  if (!sel) return;
  const prev = normalizeCliProviderId(sel.value || "agy");
  const defId = getDefaultCliProviderId();
  const providers = Array.isArray(state.providers) && state.providers.length > 0
    ? getSettingsCliProvidersRenderList()
    : [
        { id: "agy", name: "Antigravity (agy)", available: true, connected: true, isDefault: true, version: "" },
        { id: "codex", name: "Codex CLI", available: true, connected: false, isDefault: false, version: "" },
        { id: "claude", name: "Claude Code", available: true, connected: false, isDefault: false, version: "" },
      ];
  sel.innerHTML = providers
    .map((p) => {
      const avail = p.available !== false;
      const connected = isProviderConnected(p);
      const isDef = isProviderDefault(p);
      const ver = formatCliVersionShort(p.version);
      const verPart = ver ? ` · ${ver}` : "";
      let suffix = "";
      if (!avail) {
        suffix = " · 不可用";
      } else if (connected) {
        suffix = `${verPart} · 已接入${isDef ? " · 默认" : ""}`;
      } else {
        suffix = `${verPart} · 未接入（可选用或去配置页一键接入）`;
      }
      return `<option value="${esc(p.id)}"${!avail && p.id !== "agy" ? " disabled" : ""}>${esc(p.name || getCliProviderDisplayName(p.id))}${esc(suffix)}</option>`;
    })
    .join("");
  const desired = preferDefault ? defId : prev;
  if (providers.some((p) => p.id === desired && (p.available !== false || p.id === "agy"))) {
    sel.value = desired;
  } else if (providers.some((p) => p.id === defId && (p.available !== false || p.id === "agy"))) {
    sel.value = defId;
  } else {
    sel.value = "agy";
  }
  sel.dataset.prevProvider = sel.value;
}

function syncInviteRoleModelSuggestions({ previousProvider = "", resetHint = false } = {}) {
  const sel = document.getElementById("inviteRoleProvider");
  const modelEl = document.getElementById("inviteRoleModel");
  const datalist = document.getElementById("inviteRoleModelSuggestions");
  const hintEl = document.getElementById("inviteRoleModelHint");
  if (!sel || !modelEl) return;

  const curProvider = normalizeCliProviderId(sel.value || "agy");
  const curProvInfo = getProviderInfo(curProvider);
  const catalog = getModelCatalogForProvider(curProvider);
  const seen = new Set();
  const options = [];
  for (const m of catalog) {
    if (!m?.id || seen.has(m.id)) continue;
    seen.add(m.id);
    const labelText = [m.label && m.label !== m.id ? m.label : "", m.isDefault ? "默认" : ""].filter(Boolean).join(" · ");
    options.push(`<option value="${esc(m.id)}"${labelText ? ` label="${esc(labelText)}"` : ""}></option>`);
  }
  if (datalist) {
    datalist.innerHTML = options.join("");
  }

  const defaultModel = getProviderDefaultModel(curProvider);
  modelEl.placeholder = defaultModel
    ? `留空沿用默认：${defaultModel}`
    : `留空沿用 ${getCliProviderDisplayName(curProvider)} 默认模型`;

  if (resetHint && hintEl) {
    hintEl.textContent = "";
    hintEl.classList.add("hidden");
  }

  let hasSpecificHint = false;
  const prevProvider = previousProvider ? normalizeCliProviderId(previousProvider) : "";
  if (prevProvider && prevProvider !== curProvider) {
    const curVal = modelEl.value.trim();
    if (curVal) {
      const belongsToCur = catalog.some((m) => m.id === curVal || m.baseId === curVal);
      const prevCatalog = getModelCatalogForProvider(prevProvider);
      const belongsToPrev = prevCatalog.some((m) => m.id === curVal || m.baseId === curVal);
      const belongsToAnyOther = getUnifiedModelCatalog().some(
        (m) => m.cliProvider !== curProvider && (m.id === curVal || m.baseId === curVal),
      );
      const isManual = modelEl.dataset.manualInput === "1";

      if (!belongsToCur && (!isManual || belongsToPrev || belongsToAnyOther)) {
        modelEl.value = "";
        delete modelEl.dataset.manualInput;
        if (hintEl) {
          hintEl.textContent = `已切换至 ${getCliProviderDisplayName(curProvider)}，原 ${getCliProviderShortName(prevProvider)} 模型「${curVal}」已清空（留空将使用 ${defaultModel || "默认模型"}）`;
          hintEl.classList.remove("hidden");
          hasSpecificHint = true;
        }
      } else if (!belongsToCur && hintEl) {
        hintEl.textContent = `当前引擎为 ${getCliProviderDisplayName(curProvider)}，请确认自定义模型「${curVal}」受该引擎支持`;
        hintEl.classList.remove("hidden");
        hasSpecificHint = true;
      } else if (hintEl) {
        hintEl.textContent = "";
        hintEl.classList.add("hidden");
      }
    } else if (hintEl) {
      hintEl.textContent = "";
      hintEl.classList.add("hidden");
    }
  }

  if (!hasSpecificHint && hintEl && curProvInfo && curProvInfo.available !== false && !isProviderConnected(curProvInfo)) {
    hintEl.textContent = `提示：${getCliProviderDisplayName(curProvider)} 已检测到但尚未接入，可直接选用，或前往「设置 → 本地 CLI 引擎与模型」一键接入。`;
    hintEl.classList.remove("hidden");
  }
}

async function loadExtensionTemplates() {
  try {
    const activeChat = state.activeView?.kind === "chat" ? state.chats.find((c) => c.id === state.activeView.id) : null;
    const cwd = activeChat?.defaultCwd || state.newChat?.cwd || "";
    const qs = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    const res = await api(`/api/extensions/templates${qs}`);
    const list = Array.isArray(res?.templates) ? res.templates : Array.isArray(res?.items) ? res.items : Array.isArray(res) ? res : [];
    state.extensionTemplates = list;
  } catch {}
  return state.extensionTemplates;
}

function openInviteRoleModal(chatId, initialRole = "dev") {
  state.inviteRoleModalChatId = chatId;
  const chat = state.chats.find((c) => c.id === chatId);
  populateReviewerSelect();
  populateInviteRoleProviderSelect({ preferDefault: true });
  const modelElPre = document.getElementById("inviteRoleModel");
  if (modelElPre) {
    modelElPre.value = "";
    delete modelElPre.dataset.manualInput;
  }
  syncInviteRoleModelSuggestions({ resetHint: true });
  void loadProvidersCatalog().then(() => {
    populateInviteRoleProviderSelect();
    syncInviteRoleModelSuggestions();
  });
  const quotaEl = document.getElementById("inviteRoleQuotaHint");
  if (quotaEl) {
    if (chat) {
      const st = getChatTeamStats(chat);
      const scaleOn = chat.scaling ? chat.scaling.enabled !== false : state.config?.collab?.dynamicScalingEnabled !== false;
      quotaEl.textContent = `当前群内：研发 ${st.devCount}/${st.maxDev} · 测试 ${st.qaCount}/${st.maxQa} · 动态角色 ${st.dynamicCount}/${st.maxTotalDynamic} · 自动分工${scaleOn ? "已开启" : "已关闭"}（手动拉入不受自动上限限制）`;
      quotaEl.classList.remove("hidden");
    } else {
      quotaEl.classList.add("hidden");
    }
  }
  const devSel = document.getElementById("inviteMrPairedDev");
  if (devSel) {
    const devs = (chat?.members || []).filter((m) => m.role === "dev");
    devSel.innerHTML =
      `<option value="">自动匹配（无研发则自动补建）</option>` +
      devs.map((d) => `<option value="${esc(d.id)}">${esc(d.label)}${d.specialty ? ` (${esc(d.specialty)})` : ""}</option>`).join("");
  }
  const labelEl = document.getElementById("inviteRoleLabel");
  if (labelEl) labelEl.value = "";
  const specEl = document.getElementById("inviteRoleSpecialty");
  if (specEl) specEl.value = "";
  const pathsEl = document.getElementById("inviteRoleOwnedPaths");
  if (pathsEl) pathsEl.value = "";
  const isoEl = document.getElementById("inviteRoleIsolateWorktree");
  if (isoEl) isoEl.checked = false;
  const cwdEl = document.getElementById("inviteRoleCwd");
  if (cwdEl) cwdEl.value = "";
  const modelEl = document.getElementById("inviteRoleModel");
  if (modelEl) modelEl.value = "";
  const promptEl = document.getElementById("inviteRolePrompt");
  if (promptEl) promptEl.value = "";
  const initMsgEl = document.getElementById("inviteRoleInitialMsg");
  if (initMsgEl) initMsgEl.value = "";
  const mrUrlEl = document.getElementById("inviteMrUrl");
  if (mrUrlEl) mrUrlEl.value = "";
  const mrNoteEl = document.getElementById("inviteMrNote");
  if (mrNoteEl) mrNoteEl.value = "";
  const mrModeEl = document.getElementById("inviteMrMode");
  if (mrModeEl) mrModeEl.value = "peer_review";
  syncInviteRoleModalFields(initialRole);
  openModal("inviteRoleModal");
}

function openSendChannelModal(chatId, prefillText = "") {
  state.sendChannelModalChatId = chatId;
  const chat = state.chats.find((c) => c.id === chatId);
  const linked = getLinkedSession(chat);
  const sidEl = document.getElementById("sendChannelSessionId");
  const textEl = document.getElementById("sendChannelText");
  if (sidEl) sidEl.value = linked?.sessionId || "";
  if (textEl) textEl.value = String(prefillText || "").trim();
  const mentionRow = document.getElementById("sendChannelMentionRow");
  const mentionCb = document.getElementById("sendChannelMentionSender");
  const mentionLabel = document.getElementById("sendChannelMentionLabel");
  const triggerName = linked?.lastSenderName || "";
  const linkedSid = String(linked?.sessionId || "");
  const isGroup =
    linked?.chatType === "group" || linkedSid.startsWith("4_") || linkedSid.startsWith("2_");
  if (mentionRow && mentionCb && mentionLabel) {
    if (triggerName && isGroup) {
      mentionRow.classList.remove("hidden");
      mentionCb.checked = true;
      mentionLabel.textContent = `同时 @${triggerName} 并引用原消息`;
    } else {
      mentionRow.classList.add("hidden");
      mentionCb.checked = false;
    }
  }
  openModal("sendChannelModal");
  setTimeout(() => (sidEl?.value ? textEl?.focus() : sidEl?.focus()), 40);
}

function openSendDeliveryModal({ chat, busyTargets, text, onChoose, onCancel = null }) {
  state.pendingSendDelivery = {
    chatId: chat.id,
    onChoose,
    onCancel: typeof onCancel === "function" ? onCancel : null,
  };
  const listEl = document.getElementById("sendDeliveryTargets");
  const previewEl = document.getElementById("sendDeliveryPreview");
  const clearWrap = document.getElementById("sendDeliveryClearQueueWrap");
  const clearChk = document.getElementById("sendDeliveryClearQueue");

  const hasAnyQueue = busyTargets.some((m) => (m.runtime?.pendingCount || 0) > 0);
  if (listEl) {
    listEl.innerHTML = busyTargets
      .map((m) => {
        const rt = m.runtime || {};
        const elapsed = rt.startedAt ? fmtDuration(Math.max(0, Date.now() - rt.startedAt)) : "";
        const qCount = rt.pendingCount || 0;
        const instIdx = getMemberInstanceBadge(m, chat.members);
        return `
        <div class="delivery-target-card">
          <div class="delivery-target-info">
            ${renderRoleAvatar(m.role, { size: "sm", label: m.label, busy: true, instanceBadge: instIdx })}
            <div class="delivery-target-meta">
              <div class="delivery-target-title">
                <span>${esc(m.label)}</span>
                <span class="gc-role-badge gc-role-${esc(m.role)}">${esc(m.roleTag || m.role)}</span>
                ${renderSpecialtyPillHtml(m.specialty, { compact: true })}
                ${elapsed ? `<span class="tag mono">${esc(elapsed)}</span>` : ""}
                ${qCount > 0 ? `<span class="tag" title="${esc(formatPendingJobsTooltip(rt))}">已有排队 ${qCount}</span>` : ""}
              </div>
              <div class="delivery-target-sub">${esc(rt.lastActivity || m.currentTask || "正在思考与执行...")}</div>
            </div>
          </div>
        </div>`;
      })
      .join("");
  }
  if (previewEl) previewEl.textContent = text;
  if (clearWrap) clearWrap.classList.toggle("hidden", !hasAnyQueue);
  if (clearChk) clearChk.checked = false;

  openModal("sendDeliveryModal");
  setTimeout(() => document.getElementById("btnConfirmInterruptSend")?.focus(), 40);
}

function renderManualInterruptModalList(chat) {
  const listEl = document.getElementById("manualInterruptList");
  if (!listEl) return;
  const active = getSortedBusyMembers(chat).filter(
    (m) => m.runtime?.busy || m.runtime?.inTurn || (m.runtime?.pendingCount || 0) > 0,
  );
  if (!active.length) {
    closeModal("manualInterruptModal");
    return;
  }
  listEl.innerHTML = active
    .map((m) => {
      const rt = m.runtime || {};
      const elapsed = rt.busy && rt.startedAt ? fmtDuration(Math.max(0, Date.now() - rt.startedAt)) : "";
      const qCount = rt.pendingCount || 0;
      const isRunning = Boolean(rt.busy || rt.inTurn);
      const instIdx = getMemberInstanceBadge(m, chat.members);
      return `
      <div class="delivery-target-card">
        <div class="delivery-target-info">
          ${renderRoleAvatar(m.role, { size: "sm", label: m.label, busy: isRunning, instanceBadge: instIdx })}
          <div class="delivery-target-meta">
            <div class="delivery-target-title">
              <span>${esc(m.label)}</span>
              <span class="gc-role-badge gc-role-${esc(m.role)}">${esc(m.roleTag || m.role)}</span>
              ${renderSpecialtyPillHtml(m.specialty, { compact: true })}
              ${elapsed ? `<span class="tag mono">${esc(elapsed)}</span>` : ""}
              ${qCount > 0 ? `<span class="tag" title="${esc(formatPendingJobsTooltip(rt))}">排队 ${qCount}</span>` : ""}
            </div>
            <div class="delivery-target-sub">${esc(isRunning ? rt.lastActivity || m.currentTask || "处理中..." : `等待执行 ${qCount} 条排队消息`)}</div>
          </div>
        </div>
        <div class="delivery-target-actions">
          ${
            isRunning && qCount > 0
              ? `<button type="button" class="btn-interrupt-next" data-interrupt-next-member="${esc(m.id)}">⚡ 打断并执行排队</button>`
              : ""
          }
          ${
            qCount > 0
              ? `<button type="button" class="btn-queue-clear" data-clear-queue-member="${esc(m.id)}">清空排队</button>`
              : ""
          }
          ${
            isRunning
              ? `<button type="button" class="btn-stop" data-abort-member="${esc(m.id)}" data-clear-queue="1">${SVG.stop}<span>${qCount > 0 ? "全部打断" : "人工打断"}</span></button>`
              : ""
          }
        </div>
      </div>`;
    })
    .join("");
  bindMemberInterruptButtons(listEl, chat);
}

function openManualInterruptModal(chat) {
  state.manualInterruptModalChatId = chat.id;
  renderManualInterruptModalList(chat);
  openModal("manualInterruptModal");
}

async function triggerManualInterrupt(chat) {
  if (!chat) return;
  const active = getSortedBusyMembers(chat).filter(
    (m) => m.runtime?.busy || m.runtime?.inTurn || (m.runtime?.pendingCount || 0) > 0,
  );
  if (!active.length) {
    showToast("当前没有正在运行或排队的角色");
    return;
  }
  if (active.length === 1) {
    const only = active[0];
    const isRunning = Boolean(only.runtime?.busy || only.runtime?.inTurn);
    try {
      if (isRunning) {
        const hasQueue = (only.runtime?.pendingCount || 0) > 0;
        await performMemberAbort(chat.id, only.id, {
          clearQueue: true,
          reason: hasQueue ? "已人工打断当前轮次并清空排队" : "已人工打断当前轮次",
          label: only.label,
        });
      } else {
        await performClearMemberQueue(chat.id, only.id, only.label);
      }
    } catch (err) {
      showToast(`打断失败: ${err.message}`, true);
    }
    return;
  }
  openManualInterruptModal(chat);
}

// ==================== Modals ====================

function openModal(modalId) {
  closeMobileDrawer();
  window.AgentWorkbench?.hideNativeBrowserImmediately?.();
  document.getElementById(modalId)?.classList.remove("hidden");
  if (modalId === "settingsModal") {
    state.settingsOpen = true;
    if (typeof ensureDeferredInitialData === "function") {
      void ensureDeferredInitialData();
    }
    if (state.settingsTab === "logs") hydrateLogConsoleFromState();
    else if (state.settingsTab === "audit") renderAudit();
  }
}

function closeModal(modalId) {
  document.getElementById(modalId)?.classList.add("hidden");
  if (modalId === "settingsModal") {
    const wasExtTab = state.settingsTab === "extensions";
    state.settingsOpen = false;
    clearRemotePairCountdown();
    if (typeof pauseMonitorPerfHud === "function") pauseMonitorPerfHud();
    if (wasExtTab) void loadExtensionTemplates();
  }
  if (modalId === "sendDeliveryModal") {
    const cancelled = state.pendingSendDelivery;
    state.pendingSendDelivery = null;
    if (typeof cancelled?.onCancel === "function") {
      try {
        cancelled.onCancel();
      } catch {}
    }
  }
  if (modalId === "manualInterruptModal") state.manualInterruptModalChatId = "";
  if (modalId === "workspaceModal") state.workspaceModal.onCreated = null;
  if (modalId === "moveChatWorkspaceModal") state.moveChatWsModalChatId = "";
  if (modalId === "rewindModal") {
    state.rewindModalChatId = "";
    state.rewindModalHighlightId = "";
  }
  if (modalId === "globalSearchModal") window.WorkbenchGlobalSearch?.onClosed?.();
  flushPendingMobileChromeResync();
  window.AgentWorkbench?.syncNativeBrowserBounds?.({ force: true });
}

function openSettingsModal(tab = "config") {
  closeMobileDrawer();
  switchSettingsTab(tab);
  openModal("settingsModal");
}

function switchSettingsTab(tab) {
  state.settingsTab = tab;
  document.querySelectorAll("#settingsTabs .settings-nav-item").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-settings-tab") === tab);
  });
  document.querySelectorAll(".settings-panel").forEach((p) => {
    p.classList.toggle("active", p.id === `settings-panel-${tab}`);
  });
  const heading = document.getElementById("settingsPanelHeading");
  if (heading) heading.textContent = SETTINGS_HEADINGS[tab] || "设置";
  if (tab === "config") {
    void detectCliProviders({ silent: true });
  }
  if (tab === "audit") renderAudit();
  if (tab === "logs") hydrateLogConsoleFromState();
  if (tab === "memory") window.WorkbenchMemoryPanel?.onOpenTab?.();
  if (tab === "extensions") {
    const extRoot = document.getElementById("extensionsPanelRoot");
    if (extRoot) window.WorkbenchExtensionsPanel?.renderInto?.(extRoot);
  }
  if (tab === "monitor") {
    if (typeof mountOrRefreshMonitorPerfHud === "function") mountOrRefreshMonitorPerfHud();
  } else if (typeof pauseMonitorPerfHud === "function") {
    pauseMonitorPerfHud();
  }
  if (tab === "remote") {
    void loadAuthStatus();
    void loadRemoteInfo();
    window.WorkbenchLockedUse?.onOpenTab?.();
  }
}

// ==================== Remote Access & Mobile Settings ====================

let remotePairCountdownTimer = null;

function clearRemotePairCountdown() {
  if (remotePairCountdownTimer) {
    clearInterval(remotePairCountdownTimer);
    remotePairCountdownTimer = null;
  }
}

function describeUserAgent(ua) {
  const raw = String(ua || "").trim();
  if (!raw) return "未知设备";
  let os = "桌面设备";
  if (/iPhone/i.test(raw)) os = "iPhone";
  else if (/iPad/i.test(raw)) os = "iPad";
  else if (/Android/i.test(raw)) os = "Android";
  else if (/Macintosh|Mac OS X/i.test(raw)) os = "macOS";
  else if (/Windows/i.test(raw)) os = "Windows";
  else if (/Linux/i.test(raw)) os = "Linux";

  let browser = "";
  if (/Edg\//i.test(raw)) browser = "Edge";
  else if (/Chrome|CriOS/i.test(raw)) browser = "Chrome";
  else if (/Firefox|FxiOS/i.test(raw)) browser = "Firefox";
  else if (/Safari/i.test(raw)) browser = "Safari";
  else if (/curl/i.test(raw)) browser = "curl";

  return browser ? `${os} · ${browser}` : os;
}

function syncRemoteLogoutVisibility() {
  const st = state.authStatus;
  const isRemoteAuthed = Boolean(st && !st.isLoopback && st.authenticated);
  const logoutBar = document.getElementById("remoteLogoutBar");
  if (logoutBar) logoutBar.classList.toggle("hidden", !isRemoteAuthed);
  const footerBtn = document.getElementById("btnFooterLogout");
  if (footerBtn) footerBtn.classList.toggle("hidden", !isRemoteAuthed);
}

async function loadAuthStatus() {
  try {
    const resp = await fetch("/auth/status", {
      headers: { "X-Requested-With": "fetch" },
    });
    if (resp.status === 401) {
      redirectToLogin();
      return null;
    }
    const data = await resp.json().catch(() => null);
    if (data?.ok) {
      state.authStatus = data;
      syncRemoteLogoutVisibility();
      if (data.authRequired && !data.authenticated) {
        redirectToLogin();
      }
      return data;
    }
  } catch {}
  return null;
}

async function performRemoteLogout() {
  try {
    await fetch("/auth/logout", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Requested-With": "fetch",
      },
      body: "{}",
    });
  } catch {}
  location.replace("/login");
}

function syncRemoteConfigInState(info) {
  if (!info || !state.config || typeof state.config !== "object") return;
  state.config.remoteAccess = {
    ...(state.config.remoteAccess || {}),
    enabled: Boolean(info.enabled),
    host: info.host || "127.0.0.1",
    allowLoopbackBypass: info.allowLoopbackBypass !== false,
    sessionTtlDays: Number(info.sessionTtlDays) || 7,
    ...(info.tunnelPort !== undefined ? { tunnelPort: Number(info.tunnelPort) || 0 } : {}),
    ...(info.publicBaseUrl !== undefined ? { publicBaseUrl: String(info.publicBaseUrl || "") } : {}),
  };
}

async function loadRemoteInfo({ silent = false } = {}) {
  try {
    const res = await api("/api/remote/info");
    const info = res?.info || res;
    state.remoteInfo = info;
    syncRemoteConfigInState(info);
    renderRemoteSettingsPanel();
    return info;
  } catch (err) {
    if (!silent && !err?.isAuthError) {
      showToast(`读取远程访问信息失败: ${err.message}`, true);
    }
    return null;
  }
}

function mountSafeQrSvg(container, svgMarkup) {
  if (!container) return;
  container.innerHTML = "";
  const raw = String(svgMarkup || "").trim();
  if (!raw) return;
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(raw, "image/svg+xml");
    const svg = doc.documentElement;
    if (svg && svg.tagName && svg.tagName.toLowerCase() === "svg" && !doc.querySelector("parsererror")) {
      container.appendChild(document.importNode(svg, true));
      return;
    }
  } catch {}
  if (raw.startsWith("<svg")) {
    container.innerHTML = raw;
  }
}

function renderRemotePairResult(pair) {
  const box = document.getElementById("remotePairResult");
  const qrBox = document.getElementById("remotePairQrBox");
  const urlEl = document.getElementById("remotePairUrlText");
  const cdEl = document.getElementById("remotePairCountdown");
  if (!box || !qrBox || !urlEl || !cdEl) return;

  clearRemotePairCountdown();
  if (!pair || !pair.pairUrl) {
    box.classList.add("hidden");
    return;
  }

  state.remotePair = pair;
  box.classList.remove("hidden", "is-expired");
  mountSafeQrSvg(qrBox, pair.qrSvg || "");
  urlEl.textContent = pair.pairUrl;

  const expiresAtMs = typeof pair.expiresAt === "number" ? pair.expiresAt : Date.parse(pair.expiresAt || "");
  const updateTick = () => {
    if (!Number.isFinite(expiresAtMs)) {
      cdEl.classList.remove("is-expired");
      cdEl.textContent = "一次性配对二维码有效（约 3 分钟）";
      return;
    }
    const remSec = Math.ceil((expiresAtMs - Date.now()) / 1000);
    if (remSec <= 0) {
      clearRemotePairCountdown();
      box.classList.add("is-expired");
      cdEl.classList.add("is-expired");
      cdEl.textContent = "二维码已过期，请点击重新生成";
      return;
    }
    const mm = String(Math.floor(remSec / 60)).padStart(2, "0");
    const ss = String(remSec % 60).padStart(2, "0");
    cdEl.classList.remove("is-expired");
    cdEl.textContent = `有效剩余 ${mm}:${ss}（扫码一次即失效）`;
  };

  updateTick();
  if (Number.isFinite(expiresAtMs)) {
    remotePairCountdownTimer = setInterval(updateTick, 1000);
  }
}

function renderRemoteSettingsPanel() {
  const info = state.remoteInfo;
  syncRemoteLogoutVisibility();
  if (!info) return;

  const enabledBadge = document.getElementById("remoteEnabledBadge");
  if (enabledBadge) {
    enabledBadge.className = `tag ${info.enabled ? "tag-green" : ""}`;
    enabledBadge.textContent = info.enabled ? "已开启" : "未开启";
  }

  const pwdBadge = document.getElementById("remotePwdBadge");
  if (pwdBadge) {
    pwdBadge.className = `tag ${info.hasPassword ? "tag-green" : "tag-amber"}`;
    pwdBadge.textContent = info.hasPassword ? "已设置访问密码" : "未设置密码";
  }

  const pwdBtn = document.getElementById("btnSaveRemotePassword");
  if (pwdBtn) {
    pwdBtn.textContent = info.hasPassword ? "更新密码" : "设置密码";
  }

  const tunnelBadge = document.getElementById("remoteTunnelBadge");
  const activeTunnelPort = Number(info.activeTunnelPort) || 0;
  if (tunnelBadge) {
    if (activeTunnelPort > 0) {
      tunnelBadge.textContent = `隧道入口 127.0.0.1:${activeTunnelPort} 已开启（强制鉴权）`;
      tunnelBadge.className = "tag tag-blue";
    } else {
      tunnelBadge.textContent = "";
      tunnelBadge.className = "tag tag-blue hidden";
    }
  }

  const listenEl = document.getElementById("remoteListeningHost");
  if (listenEl) {
    const activeHost = info.activeListeningHost || info.host || "127.0.0.1";
    listenEl.textContent = `${activeHost}:${info.port || ""}`;
  }

  const tlsMetaEl = document.getElementById("remoteTlsMeta");
  if (tlsMetaEl) {
    if (info.tls?.enabled && info.tls?.port) {
      tlsMetaEl.textContent = `HTTPS 端口：${info.tls.port}`;
      tlsMetaEl.classList.remove("hidden");
    } else {
      tlsMetaEl.textContent = "";
      tlsMetaEl.classList.add("hidden");
    }
  }

  const restartBanner = document.getElementById("remoteRestartBanner");
  if (restartBanner) {
    restartBanner.classList.toggle("hidden", !info.needsRestart);
  }

  const enabledCb = document.getElementById("cfgRemoteEnabled");
  if (enabledCb) enabledCb.checked = Boolean(info.enabled);
  const loopbackCb = document.getElementById("cfgRemoteAllowLoopback");
  if (loopbackCb) loopbackCb.checked = info.allowLoopbackBypass !== false;
  const hostInput = document.getElementById("cfgRemoteHost");
  if (hostInput) hostInput.value = info.host || "127.0.0.1";
  const ttlInput = document.getElementById("cfgRemoteSessionTtl");
  if (ttlInput) ttlInput.value = String(info.sessionTtlDays || 7);
  const publicUrlInput = document.getElementById("cfgRemotePublicBaseUrl");
  const normalizedPublicBaseUrl = String(info.publicBaseUrl || "").trim().replace(/\/+$/, "");
  if (publicUrlInput) publicUrlInput.value = normalizedPublicBaseUrl;
  const tunnelPortInput = document.getElementById("cfgRemoteTunnelPort");
  if (tunnelPortInput) {
    tunnelPortInput.value = info.tunnelPort !== undefined ? String(info.tunnelPort) : "18767";
  }

  // Entry URLs for QR pairing: prioritize configured publicBaseUrl first, then LAN IPv4 addresses
  const rawLanList = Array.isArray(info.lanAddresses) ? info.lanAddresses : [];
  const entryList = [];
  if (normalizedPublicBaseUrl) {
    entryList.push({
      iface: "公网/内网入口",
      url: normalizedPublicBaseUrl,
      isPublicEntry: true,
    });
  }
  for (const item of rawLanList) {
    const u = String(item?.url || "").trim().replace(/\/+$/, "");
    if (!u || entryList.some((e) => e.url === u)) continue;
    entryList.push({ ...item, url: u, isPublicEntry: false });
  }

  if (
    !state.selectedPairBaseUrl ||
    (entryList.length && !entryList.some((x) => x.url === state.selectedPairBaseUrl))
  ) {
    const curOriginMatch = !isLoopbackHost()
      ? entryList.find((x) => x.url === location.origin)
      : null;
    state.selectedPairBaseUrl = normalizedPublicBaseUrl || curOriginMatch?.url || entryList[0]?.url || "";
  }

  const lanWrap = document.getElementById("remoteLanList");
  if (lanWrap) {
    if (!entryList.length) {
      lanWrap.innerHTML = '<div class="empty-state">未配置公网/内网入口，且未检测到可用的局域网 IPv4 地址</div>';
    } else {
      lanWrap.innerHTML = entryList
        .map((item) => {
          const isSelected = item.url === state.selectedPairBaseUrl;
          return `
          <div class="remote-lan-row ${isSelected ? "is-selected" : ""}">
            <div class="remote-lan-main">
              <span class="tag ${item.isPublicEntry ? "tag-blue" : ""}">${esc(item.iface || "LAN")}</span>
              <span class="remote-lan-url" title="${esc(item.url)}">${esc(item.url)}</span>
            </div>
            <div class="remote-lan-actions">
              <button type="button" class="btn btn-ghost btn-xs" data-select-pair-base="${esc(item.url)}">${isSelected ? "扫码默认地址" : "用于扫码"}</button>
              <button type="button" class="btn btn-secondary btn-xs" data-copy-lan-url="${esc(item.url)}">复制</button>
            </div>
          </div>`;
        })
        .join("");

      lanWrap.querySelectorAll("[data-select-pair-base]").forEach((btn) => {
        btn.addEventListener("click", () => {
          state.selectedPairBaseUrl = btn.getAttribute("data-select-pair-base") || "";
          renderRemoteSettingsPanel();
        });
      });

      lanWrap.querySelectorAll("[data-copy-lan-url]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const url = btn.getAttribute("data-copy-lan-url") || "";
          const ok = await copyTextWithFallback(url);
          showToast(ok ? `已复制 ${url}` : "复制失败，请长按地址手动复制", !ok);
        });
      });
    }
  }

  // Active sessions
  const sessions = Array.isArray(info.sessions) ? info.sessions : [];
  const countEl = document.getElementById("remoteSessionsCount");
  if (countEl) countEl.textContent = String(sessions.length);
  const revokeAllBtn = document.getElementById("btnRevokeAllSessions");
  if (revokeAllBtn) revokeAllBtn.disabled = sessions.length === 0;

  const sessWrap = document.getElementById("remoteSessionsList");
  if (sessWrap) {
    if (!sessions.length) {
      sessWrap.innerHTML = '<div class="empty-state">暂无活跃远程会话</div>';
    } else {
      sessWrap.innerHTML = sessions
        .map((s) => {
          const devLabel = describeUserAgent(s.userAgent);
          return `
          <div class="remote-session-row">
            <div class="remote-session-main">
              <div class="remote-session-title" title="${esc(s.userAgent || "")}">
                <span>${esc(devLabel)}</span>
                ${s.isCurrent ? '<span class="tag tag-blue">当前设备</span>' : ""}
                <span class="mono muted" style="font-size:11px;">${esc(s.ip || "-")}</span>
              </div>
              <div class="remote-session-meta">
                <span>登录：${esc(fmtDateTime(s.createdAt))}</span>
                <span>活跃：${esc(fmtAgo(s.lastSeenAt || s.createdAt))}</span>
                <span>过期：${esc(fmtDateTime(s.expiresAt))}</span>
              </div>
            </div>
            <button type="button" class="btn btn-danger btn-xs" data-revoke-session="${esc(s.id)}" data-revoke-current="${s.isCurrent ? "1" : "0"}">下线</button>
          </div>`;
        })
        .join("");

      sessWrap.querySelectorAll("[data-revoke-session]").forEach((btn) => {
        btn.addEventListener("click", async () => {
          const sid = btn.getAttribute("data-revoke-session");
          const isCur = btn.getAttribute("data-revoke-current") === "1";
          if (!sid) return;
          if (isCur && !confirm("下线当前设备会话将立即退出登录，确定继续吗？")) return;
          btn.disabled = true;
          try {
            await api(`/api/remote/sessions/${encodeURIComponent(sid)}`, { method: "DELETE" });
            if (isCur) {
              redirectToLogin();
              return;
            }
            showToast("已下线该远程会话");
            await loadRemoteInfo({ silent: true });
          } catch (err) {
            if (!err?.isAuthError) showToast(`下线失败: ${err.message}`, true);
            btn.disabled = false;
          }
        });
      });
    }
  }
}

async function renderChannelSessionModalList() {
  const listEl = document.getElementById("channelModalList");
  if (!listEl) return;
  const q = (document.getElementById("channelModalSearch")?.value || "").trim().toLowerCase();
  const filtered = state.channelSessions.filter((s) => {
    if (!q) return true;
    return `${s.title || ""} ${s.id || ""}`.toLowerCase().includes(q);
  });
  if (!filtered.length) {
    listEl.innerHTML = `<div class="empty-state">${state.channelSessions.length ? "无匹配会话" : "未拉取到外部会话，可按输入 ID 打开"}</div>`;
    return;
  }
  listEl.innerHTML = filtered
    .map(
      (s) => `
    <button type="button" class="channel-modal-item" data-pick-channel-id="${esc(s.id)}" data-pick-channel-title="${esc(s.title || s.id)}" data-pick-channel-type="${esc(s.type || "dm")}">
      <div style="display:flex;align-items:center;gap:8px;min-width:0;">
        <span class="tag">${s.type === "group" ? "群" : "私"}</span>
        <strong class="truncate">${esc(s.title || s.id)}</strong>
      </div>
      <span class="mono muted">${esc(s.id)}</span>
    </button>`,
    )
    .join("");

  listEl.querySelectorAll("[data-pick-channel-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      openAutoReplySessionStub(
        btn.getAttribute("data-pick-channel-id"),
        btn.getAttribute("data-pick-channel-title"),
        btn.getAttribute("data-pick-channel-type"),
      );
      closeModal("openChannelSessionModal");
    });
  });
}

function openAutoReplySessionStub(sessionId, sessionTitle = "", chatType = "", { navigate = true } = {}) {
  const sid = String(sessionId || "").trim();
  if (!sid) return;
  if (!state.pinnedAutoReplySessions.some((s) => s.sessionId === sid)) {
    state.pinnedAutoReplySessions.unshift({
      sessionId: sid,
      sessionTitle: sessionTitle || sid,
      chatType: chatType || (sid.startsWith("4_") || sid.startsWith("2_") ? "group" : "dm"),
      openedAt: Date.now(),
    });
  }
  if (navigate) {
    navigateTo({ kind: "autoreply", id: sid }, { force: true });
  }
}

// ==================== Data Loaders & SSE ====================

let autoReplyReloadTimer = null;
const _chatHydratePromises = new Map();
const _chatHydrateErrors = new Map();
let _deferredDataPromise = null;
let _deferredDataLoaded = false;

const _uiFlushState = {
  rafId: 0,
  status: false,
  sidebar: false,
  workspace: false,
  audit: false,
  workbenchChats: new Map(),
};

function flushPendingUi() {
  _uiFlushState.rafId = 0;
  const doStatus = _uiFlushState.status;
  const doSidebar = _uiFlushState.sidebar;
  const doWorkspace = _uiFlushState.workspace;
  const doAudit = _uiFlushState.audit;
  const wbChats = _uiFlushState.workbenchChats.size > 0 ? [..._uiFlushState.workbenchChats.values()] : null;

  _uiFlushState.status = false;
  _uiFlushState.sidebar = false;
  _uiFlushState.workspace = false;
  _uiFlushState.audit = false;
  _uiFlushState.workbenchChats.clear();

  if (doStatus) renderStatus();
  if (doSidebar && !doStatus) renderSidebar();
  if (doWorkspace) renderWorkspace();
  if (wbChats) {
    const activeChatId = state.activeView?.kind === "chat" ? state.activeView.id : "";
    for (let i = 0; i < wbChats.length; i++) {
      const c = wbChats[i];
      // Active chat (non-splitView) was already synced inside renderWorkspace -> AgentWorkbench.onWorkspaceRendered()
      if (doWorkspace && !state.splitView && c.id === activeChatId) continue;
      window.AgentWorkbench?.onChatUpdated?.(c);
    }
  }
  if (doAudit && state.settingsOpen && state.settingsTab === "audit") {
    renderAudit();
  }
}

function scheduleUiFlush({ status = false, sidebar = false, workspace = false, audit = false, workbenchChat = null } = {}) {
  if (status) _uiFlushState.status = true;
  if (sidebar) _uiFlushState.sidebar = true;
  if (workspace) _uiFlushState.workspace = true;
  if (audit) _uiFlushState.audit = true;
  if (workbenchChat && workbenchChat.id) {
    _uiFlushState.workbenchChats.set(workbenchChat.id, workbenchChat);
  }
  if (_uiFlushState.rafId) return;
  if (typeof requestAnimationFrame === "function") {
    _uiFlushState.rafId = requestAnimationFrame(flushPendingUi);
  } else {
    _uiFlushState.rafId = setTimeout(flushPendingUi, 16);
  }
}

async function ensureChatHydrated(chatId, { force = false } = {}) {
  const cid = String(chatId || "").trim();
  if (!cid) return null;
  const existing = state.chats.find((c) => c.id === cid);
  if (existing && !existing._summary && !force) return existing;
  if (_chatHydratePromises.has(cid)) return _chatHydratePromises.get(cid);
  _chatHydrateErrors.delete(cid);
  const p = api(`/api/chats/${encodeURIComponent(cid)}`)
    .then((res) => {
      if (res?.chat) {
        const cur = state.chats.find((c) => c.id === cid);
        if (
          cur &&
          !cur._summary &&
          (cur.updatedAt || 0) >= (res.chat.updatedAt || 0) &&
          (cur.timeline?.length || 0) >= (res.chat.timeline?.length || 0)
        ) {
          return cur;
        }
        upsertChatInState(res.chat);
        return res.chat;
      }
      _chatHydrateErrors.set(cid, "未返回有效对话数据");
      renderWorkspace({ force: true });
      return null;
    })
    .catch((err) => {
      if (!err?.isAuthError) {
        _chatHydrateErrors.set(cid, err?.message || "网络异常");
        renderWorkspace({ force: true });
      }
      return null;
    })
    .finally(() => {
      _chatHydratePromises.delete(cid);
    });
  _chatHydratePromises.set(cid, p);
  return p;
}

function patchAutoReplyChatsFromAuditEntry(entry, payload = {}) {
  if (!entry || !entry.sessionId) return { found: false, needsReload: true };
  const sid = entry.sessionId;
  const idx = state.autoReplyChats.findIndex((c) => c.sessionId === sid);
  if (idx < 0) return { found: false, needsReload: true };

  const prevChat = state.autoReplyChats[idx];
  const prevEntries = Array.isArray(prevChat.entries) ? prevChat.entries : [];
  const nextEntries = prevEntries.slice();
  const eIdx = nextEntries.findIndex((x) => x && x.id === entry.id);
  const prevStatus = eIdx >= 0 ? nextEntries[eIdx]?.status : "";
  if (eIdx >= 0) nextEntries[eIdx] = entry;
  else {
    nextEntries.push(entry);
    if (nextEntries.length > 300) nextEntries.shift();
  }

  let repliedCount = 0;
  let skippedCount = 0;
  let pausedCount = 0;
  let errorCount = 0;
  let processingCount = 0;
  let lastActivityAt = prevChat.lastActivityAt || 0;
  let lastSender = prevChat.lastSender || "";
  let lastPreview = prevChat.lastPreview || "";

  for (let i = 0; i < nextEntries.length; i++) {
    const e = nextEntries[i];
    if (!e) continue;
    const ts = Math.max(e.updatedAt || 0, e.receivedAt || 0);
    if (ts >= lastActivityAt) {
      lastActivityAt = ts;
      lastSender = e.senderName || "";
      lastPreview = e.replyText ? `回复: ${e.replyText}` : e.cleanText || e.text || e.reason || "";
    }
    if (e.status === "replied" || e.status === "dry_run" || e.status === "escalated") repliedCount++;
    else if (e.status === "paused") pausedCount++;
    else if (e.status === "error") errorCount++;
    else if (e.status === "processing") processingCount++;
    else skippedCount++;
  }

  const hasCooldownMeta = typeof payload.humanCooldownActive === "boolean" || typeof entry.humanCooldownActive === "boolean";
  const humanCooldownActive = hasCooldownMeta
    ? Boolean(payload.humanCooldownActive ?? entry.humanCooldownActive)
    : Boolean(prevChat.humanCooldownActive);
  const humanCooldownRemainingMs =
    typeof payload.humanCooldownRemainingMs === "number"
      ? payload.humanCooldownRemainingMs
      : typeof entry.humanCooldownRemainingMs === "number"
        ? entry.humanCooldownRemainingMs
        : prevChat.humanCooldownRemainingMs || 0;

  const hasThreads = Boolean(prevChat.threadInfo?.conversations?.length);
  const isNoiseOnly =
    !hasThreads &&
    !humanCooldownActive &&
    repliedCount === 0 &&
    pausedCount === 0 &&
    errorCount === 0 &&
    processingCount === 0 &&
    nextEntries.length > 0 &&
    nextEntries.every((e) => AUTO_REPLY_NOISE_REASONS.has(e.reason));

  const updatedChat = {
    ...prevChat,
    sessionTitle: entry.sessionTitle || prevChat.sessionTitle || sid,
    lastActivityAt,
    lastSender,
    lastPreview,
    repliedCount,
    skippedCount,
    pausedCount,
    errorCount,
    processingCount,
    humanCooldownActive,
    humanCooldownRemainingMs,
    isNoiseOnly,
    entries: nextEntries,
  };
  const nextList = state.autoReplyChats.slice();
  nextList[idx] = updatedChat;
  state.autoReplyChats = nextList;

  // Streaming progress updates need zero HTTP reload; terminal transitions only reload if server omitted cooldown metadata
  const isStreaming = entry.status === "processing";
  const isTerminalTransition = !isStreaming && (prevStatus === "processing" || prevStatus !== entry.status);
  const needsReload = Boolean(isTerminalTransition && !hasCooldownMeta);
  return { found: true, needsReload };
}

async function loadAutoReplyChats() {
  try {
    const res = await api("/api/autoreply-chats");
    state.autoReplyChats = res.chats || [];
    scheduleUiFlush({ sidebar: true, workspace: true });
    notifyPluginsAutoReplyUpdated();
  } catch {}
}

function scheduleAutoReplyChatsReload() {
  clearTimeout(autoReplyReloadTimer);
  autoReplyReloadTimer = setTimeout(loadAutoReplyChats, 180);
}

async function loadConfig() {
  try {
    const res = await api("/api/config");
    state.config = res.config || {};
    fillConfigForm(state.config);
    populateReviewerSelect();
  } catch (err) {
    showToast(`读取配置失败: ${err.message}`, true);
  }
}

async function ensureDeferredInitialData() {
  if (_deferredDataLoaded) return;
  if (_deferredDataPromise) return _deferredDataPromise;
  _deferredDataPromise = Promise.all([
    api("/api/config").catch(() => null),
    api("/api/audit?limit=200").catch(() => null),
    api("/api/logs?limit=150").catch(() => null),
    api("/api/models?provider=all").catch(() => null),
    api("/api/providers").catch(() => null),
  ])
    .then(([cf, au, lg, mRes, pRes]) => {
      _deferredDataLoaded = true;
      if (cf?.config) {
        state.config = cf.config;
        populateReviewerSelect();
        fillConfigForm(state.config);
      }
      if (Array.isArray(au?.entries)) {
        // Merge any SSE audit entries that arrived before initial audit fetch completed
        if (state.audit.length > 0) {
          const byId = new Map();
          for (const e of state.audit) if (e?.id) byId.set(e.id, e);
          for (const e of au.entries) if (e?.id && !byId.has(e.id)) byId.set(e.id, e);
          state.audit = [...byId.values()].slice(0, 300);
        } else {
          state.audit = au.entries;
        }
        const badgeEl = document.getElementById("auditCountBadge");
        if (badgeEl) badgeEl.textContent = String(state.audit.length);
        if (state.settingsOpen && state.settingsTab === "audit") {
          renderAudit();
        }
      }
      if (Array.isArray(lg?.logs)) {
        if (state.logs.length > 0) {
          const seen = new Set();
          const combined = [];
          for (const entry of lg.logs.concat(state.logs)) {
            const key = `${entry?.ts || 0}|${entry?.level || ""}|${entry?.message || ""}`;
            if (seen.has(key)) continue;
            seen.add(key);
            combined.push(entry);
          }
          state.logs = combined.slice(-300);
        } else {
          state.logs = lg.logs.slice(-300);
        }
        _logConsoleDirty = true;
        if (state.settingsOpen && state.settingsTab === "logs") {
          hydrateLogConsoleFromState();
        }
      }
      applyModelsAndProvidersPayload(mRes, pRes);
      scheduleUiFlush({ workspace: true });
      void loadExtensionTemplates();
      void window.WorkbenchInboxPanel?.refresh?.({ silent: true });
      void window.WorkbenchAutomationsPanel?.refresh?.();
    })
    .finally(() => {
      _deferredDataPromise = null;
    });
  return _deferredDataPromise;
}

async function loadInitialData() {
  try {
    // Stage 1 (Critical Path): status (includes workspaces), chat summaries, and auto-reply sessions -> fast first paint
    const [st, ch, ar] = await Promise.all([
      api("/api/status"),
      api("/api/chats?summary=1"),
      api("/api/autoreply-chats"),
    ]);
    state.status = st.status;
    if (Array.isArray(st?.workspaces)) {
      state.workspaces = st.workspaces;
    } else {
      const wsRes = await api("/api/workspaces").catch(() => ({ workspaces: [] }));
      state.workspaces = Array.isArray(wsRes?.workspaces) ? wsRes.workspaces : [];
    }
    state.chats = (ch.chats || []).slice().sort(compareCollabChatsDesc);
    syncBrowserWatchesFromChatList(state.chats);
    state.collabSummary = ch.summary || null;
    state.roleTemplates = ch.roleTemplates || [];
    state.autoReplyChats = ar.chats || [];

    if (!isValidView(state.activeView)) {
      state.activeView = pickDefaultPrimaryView();
    }

    renderStatus();
    renderSidebar();
    renderWorkspace({ force: true });
    void loadAuthStatus();

    if (state.activeView?.kind === "chat") {
      const activeChat = state.chats.find((c) => c.id === state.activeView.id);
      if (activeChat?._summary) void ensureChatHydrated(activeChat.id);
    }
    if (state.splitView && state.secondaryView?.kind === "chat") {
      const secChat = state.chats.find((c) => c.id === state.secondaryView.id);
      if (secChat?._summary) void ensureChatHydrated(secChat.id);
    }

    if (state.activeView?.kind === "new" && document.activeElement === document.body && !isMobileTouchDevice()) {
      document.querySelector("#primaryPane [data-composer-input]")?.focus();
    }

    // Stage 2 (Non-Blocking Deferred): config, models, audit history, and logs (hidden Settings modal data)
    void ensureDeferredInitialData();
  } catch (err) {
    if (!err?.isAuthError) {
      showToast(`初始化失败: ${err.message}`, true);
    }
  }
}

let sseSource = null;
let sseConnected = false;
let sseEverConnected = false;
let sseReconnectTimer = null;
let sseReconnectAttempt = 0;
let sseRefreshInFlight = false;
let sseLastRefreshAt = 0;
let sseAuthCheckInFlight = false;
let sseHiddenSince = 0;

function setSseReconnectBanner(visible, text = "实时连接已断开，正在重连...", isError = false) {
  const banner = document.getElementById("sseReconnectBanner");
  const textEl = document.getElementById("sseReconnectText");
  if (!banner) return;
  if (textEl && text) textEl.textContent = text;
  banner.classList.toggle("is-error", Boolean(isError));
  banner.classList.toggle("hidden", !visible);
}

async function refreshStateAfterReconnect({ force = false } = {}) {
  if (authRedirecting || pageUnloading) return;
  const now = Date.now();
  if (sseRefreshInFlight || (!force && now - sseLastRefreshAt < 1500)) return;
  sseRefreshInFlight = true;
  sseLastRefreshAt = now;
  try {
    const activeChatId = state.activeView?.kind === "chat" ? state.activeView.id : "";
    const secChatId =
      state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id !== activeChatId
        ? state.secondaryView.id
        : "";
    const statusReqStartedAt = Date.now();
    const reqs = [
      api("/api/status"),
      api("/api/chats?summary=1"),
      api("/api/autoreply-chats"),
    ];
    if (activeChatId) {
      reqs.push(api(`/api/chats/${encodeURIComponent(activeChatId)}`).catch(() => null));
    }
    if (secChatId) {
      reqs.push(api(`/api/chats/${encodeURIComponent(secChatId)}`).catch(() => null));
    }
    const [st, ch, ar, activeChatRes, secChatRes] = await Promise.all(reqs);
    if (st?.status) {
      state.status = st.status;
      window.WorkbenchLockedUse?.applySummary?.(
        st.status?.lockedUse,
        st.status?.workbenchActivity?.nativeDisplayState,
      );
      window.AgentWorkbench?.reconcileNativeBrowserActivity?.({
        status: st.status,
        reason: "reconnect_status",
        beforeTs: statusReqStartedAt,
      });
    }
    if (Array.isArray(st?.workspaces)) {
      state.workspaces = st.workspaces;
    }
    if (Array.isArray(ch?.chats)) {
      const prevFullById = new Map();
      for (const prev of state.chats) {
        if (prev && !prev._summary) prevFullById.set(prev.id, prev);
      }
      state.chats = ch.chats
        .map((incoming) => {
          if (!incoming?._summary) return incoming;
          const prev = prevFullById.get(incoming.id);
          if (
            prev &&
            (prev.updatedAt || 0) === (incoming.updatedAt || 0) &&
            (prev.timeline?.length || 0) === (incoming.timelineCount ?? prev.timeline?.length ?? 0)
          ) {
            return { ...prev, ...incoming, _summary: false, timeline: prev.timeline };
          }
          return incoming;
        })
        .sort(compareCollabChatsDesc);
      if (ch.summary) state.collabSummary = ch.summary;
    }
    for (const hydratedRes of [activeChatRes, secChatRes]) {
      if (hydratedRes?.chat) {
        const idx = state.chats.findIndex((c) => c.id === hydratedRes.chat.id);
        if (idx >= 0) state.chats[idx] = hydratedRes.chat;
        else state.chats.unshift(hydratedRes.chat);
      }
    }
    syncBrowserWatchesFromChatList(state.chats);
    if (Array.isArray(ar?.chats)) {
      state.autoReplyChats = ar.chats;
    }
    if (state.activeView?.kind === "autoreply" && state.autoReplyHistoryCache.has(state.activeView.id)) {
      const sid = state.activeView.id;
      api(`/api/audit?sessionId=${encodeURIComponent(sid)}&limit=500`)
        .then((auditRes) => {
          const fetched = Array.isArray(auditRes?.entries) ? auditRes.entries : [];
          if (fetched.length) {
            _setBoundedMapEntry(state.autoReplyHistoryCache, sid, [...fetched].reverse(), _AR_HISTORY_CACHE_MAX);
            renderWorkspace();
          }
        })
        .catch(() => {});
    }
    renderStatus();
    renderSidebar();
    renderWorkspace();
  } catch (err) {
    // 401 is handled inside api() -> redirectToLogin(); network errors remain silent
  } finally {
    sseRefreshInFlight = false;
  }
}

async function probeAuthOnSseError(es) {
  if (sseAuthCheckInFlight || authRedirecting || pageUnloading) return;
  sseAuthCheckInFlight = true;
  try {
    const resp = await fetch("/auth/status", {
      headers: { "X-Requested-With": "fetch" },
    });
    if (resp.status === 401) {
      try { es?.close?.(); } catch {}
      redirectToLogin();
      return;
    }
    const st = await resp.json().catch(() => null);
    if (st?.ok) {
      state.authStatus = st;
      syncRemoteLogoutVisibility();
      if (st.authRequired && !st.authenticated) {
        try { es?.close?.(); } catch {}
        redirectToLogin();
      }
    }
  } catch {
    // Offline or server restarting — keep reconnect banner visible
  } finally {
    sseAuthCheckInFlight = false;
  }
}

function scheduleSseReconnect() {
  if (authRedirecting || pageUnloading) return;
  clearTimeout(sseReconnectTimer);
  const delay = Math.min(8000, 1500 * Math.pow(1.5, Math.min(sseReconnectAttempt, 4)));
  sseReconnectAttempt += 1;
  sseReconnectTimer = setTimeout(() => {
    if (!authRedirecting && !pageUnloading) {
      connectSse();
    }
  }, delay);
}

// ==================== Native ESM Delta, Prewarm & Perf HUD ====================

const PREWARM_COOLDOWN_MS = 15_000;

let sseClientId = "";
let _focusReporter = null;
let _monitorPerfHud = null;
let _monitorPerfHudSlotEl = null;
let _lastPrewarmKey = "";
let _lastPrewarmAt = 0;

function getWorkbenchModules() {
  return typeof window !== "undefined" && window.WorkbenchModules ? window.WorkbenchModules : null;
}

function getVisibleActiveChatIds() {
  const ids = [];
  if (state.activeView?.kind === "chat" && state.activeView.id) {
    ids.push(String(state.activeView.id));
  }
  if (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id) {
    const secId = String(state.secondaryView.id);
    if (!ids.includes(secId)) ids.push(secId);
  }
  return ids;
}

function getFocusReporter() {
  const mods = getWorkbenchModules();
  if (_focusReporter && !_focusReporter._isFallback) {
    return _focusReporter;
  }
  const postFocusFn = async (body) => {
    const cid = String(body?.clientId || sseClientId || "").trim();
    if (!cid) return null;
    return api("/api/events/focus", {
      method: "POST",
      body: JSON.stringify({
        clientId: cid,
        activeChatIds: Array.isArray(body?.activeChatIds) ? body.activeChatIds : [],
      }),
    });
  };
  if (mods?.createFocusReporter) {
    _focusReporter?.dispose?.();
    _focusReporter = mods.createFocusReporter({
      debounceMs: 120,
      endpoint: "/api/events/focus",
      postFocusFn,
      onError: () => {},
    });
    return _focusReporter;
  }
  if (!_focusReporter) {
    let timer = null;
    let lastKey = null;
    let pending = null;
    _focusReporter = {
      _isFallback: true,
      report(chatIds, opts = {}) {
        const list = Array.from(new Set((Array.isArray(chatIds) ? chatIds : []).filter(Boolean))).sort();
        const key = `${opts.clientId || sseClientId}:${list.join("\0")}`;
        if (key === lastKey) return false;
        pending = { activeChatIds: list, clientId: opts.clientId || sseClientId, key };
        clearTimeout(timer);
        timer = setTimeout(() => {
          timer = null;
          void this.flush();
        }, 120);
        return true;
      },
      async flush() {
        clearTimeout(timer);
        timer = null;
        if (!pending) return false;
        const p = pending;
        pending = null;
        if (p.key === lastKey) return false;
        lastKey = p.key;
        try {
          await postFocusFn({ activeChatIds: p.activeChatIds, clientId: p.clientId });
          return true;
        } catch {
          if (lastKey === p.key) lastKey = null;
          return false;
        }
      },
      reset() {
        clearTimeout(timer);
        timer = null;
        lastKey = null;
        pending = null;
      },
      dispose() {
        clearTimeout(timer);
        timer = null;
      },
    };
  }
  return _focusReporter;
}

function reportActiveFocusToServer({ immediate = false } = {}) {
  if (!sseClientId) return false;
  const reporter = getFocusReporter();
  if (!reporter) return false;
  const activeChatIds = getVisibleActiveChatIds();
  const scheduled = reporter.report(activeChatIds, { clientId: sseClientId });
  if (immediate) {
    void reporter.flush?.();
  }
  return scheduled;
}

function triggerPoolPrewarm(overrides = {}) {
  try {
    const eff = typeof getEffectiveNewChatSettings === "function" ? getEffectiveNewChatSettings() : {};
    const workspaceId = String(overrides.workspaceId !== undefined ? overrides.workspaceId : eff.workspaceId || "").trim();
    const cwd = String(overrides.cwd !== undefined ? overrides.cwd : eff.cwd || "").trim();
    const provider = String(overrides.provider !== undefined ? overrides.provider : eff.provider || "agy").trim().toLowerCase() || "agy";
    const model = String(overrides.model !== undefined ? overrides.model : eff.model || "").trim();
    const effort = String(overrides.effort !== undefined ? overrides.effort : eff.effort || "").trim();

    const key = `${workspaceId}|${cwd}|${provider}|${model}|${effort}`;
    const now = Date.now();
    if (key === _lastPrewarmKey && now - _lastPrewarmAt < PREWARM_COOLDOWN_MS) {
      return false;
    }
    _lastPrewarmKey = key;
    _lastPrewarmAt = now;

    api("/api/pool/prewarm", {
      method: "POST",
      body: JSON.stringify({ workspaceId, cwd, provider, model, effort }),
    }).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

function triggerPoolPrewarmForChat(chat) {
  if (!chat || typeof chat !== "object") return false;
  const mod = (chat.members || []).find((m) => m && m.role === "moderator") || chat.members?.[0] || null;
  const provider = normalizeCliProviderId(mod?.provider || chat.provider || "agy");
  const model = mod?.effectiveModel || mod?.model || "";
  const effort = mod?.effort || "";
  return triggerPoolPrewarm({
    workspaceId: chat.workspaceId || "",
    cwd: mod?.effectiveCwd || chat.defaultCwd || chat.cwd || "",
    provider,
    model,
    effort,
  });
}

function mountOrRefreshMonitorPerfHud() {
  const slot = document.getElementById("monitorPerfHudSlot");
  if (!slot) return null;
  const mods = getWorkbenchModules();
  if (!mods?.mountPerfHud) return null;

  if (_monitorPerfHud && _monitorPerfHudSlotEl === slot) {
    void _monitorPerfHud.refresh();
    _monitorPerfHud.startPolling?.(10_000);
    return _monitorPerfHud;
  }

  _monitorPerfHud?.destroy?.();
  _monitorPerfHudSlotEl = slot;
  _monitorPerfHud = mods.mountPerfHud(slot, {
    fetchMetricsFn: async () => {
      const res = await api("/api/perf/metrics");
      if (res && typeof res === "object" && res.turns && typeof res.turns === "object") {
        const turns = res.turns;
        const sseBus = res.sse && typeof res.sse === "object" ? res.sse : null;
        const hasTurnSse = Boolean(
          Number(turns.sseBandwidth?.equivalentFullBytesTotal || 0) > 0 ||
            Number(turns.sseCompressionRatio || 0) > 0,
        );
        const sseMerged =
          !hasTurnSse && sseBus && Number(sseBus.legacyEquivalentBytes || 0) > 0
            ? {
                deltaBytes: Number(sseBus.deltaBytesSent || 0),
                fullBytes: Number(sseBus.legacyEquivalentBytes || 0),
                savedPct: Number(sseBus.bandwidthSavedPct || 0),
                compressionRatio:
                  Number(sseBus.deltaBytesSent || 0) > 0
                    ? Number(sseBus.legacyEquivalentBytes) / Number(sseBus.deltaBytesSent)
                    : undefined,
              }
            : undefined;
        return {
          ...turns,
          ...(sseMerged ? { sse: sseMerged } : {}),
        };
      }
      return res?.summary || res?.metrics || res?.data || res;
    },
    pollIntervalMs: 10_000,
    autoFetch: true,
    onError: () => {},
  });
  return _monitorPerfHud;
}

function pauseMonitorPerfHud() {
  _monitorPerfHud?.stopPolling?.();
}

function getVisibleChatPanes(chatId) {
  const cid = String(chatId || "");
  if (!cid) return [];
  const panes = [];
  if (state.activeView?.kind === "chat" && state.activeView.id === cid) {
    const primary = document.getElementById("primaryPane");
    if (primary && primary.querySelector(".gc-pane")?.getAttribute("data-chat-pane-id") === cid) {
      panes.push({ slotName: "primary", container: primary });
    }
  }
  if (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === cid) {
    const secondary = document.getElementById("secondaryPane");
    if (secondary && secondary.querySelector(".gc-pane")?.getAttribute("data-chat-pane-id") === cid) {
      panes.push({ slotName: "secondary", container: secondary });
    }
  }
  return panes;
}

function parseSingleElementFromHtml(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = String(html || "").trim();
  return tpl.content.firstElementChild || null;
}

function computeCollabSidebarRowMeta(c, { showMoveAction = false } = {}) {
  const isActive =
    (state.activeView?.kind === "chat" && state.activeView.id === c.id) ||
    (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === c.id);
  const busy = Boolean(c.busy);
  const rec = normalizeChatRecovery(c);
  const isRecovering = rec?.status === "resuming";
  const isPendingRecovery = Boolean(rec && rec.status !== "resuming");
  const pendingQCount = getChatPendingQuestionCount(c);
  const showSubRow = busy || pendingQCount > 0 || isRecovering || isPendingRecovery;
  const livePreview = showSubRow ? computeCollabRowPreviewText(c) : "";
  const hasUnread = !isActive && Number(c.unreadCount || 0) > 0;
  const timeLabel = c.status === "archived" ? "已归档" : fmtShortAgo(c.updatedAt);
  const dotColor = collabChatDotColor(c, { isActive });
  const structKey = [
    c.pinned ? 1 : 0,
    showMoveAction ? 1 : 0,
    showSubRow ? 1 : 0,
    pendingQCount,
    hasUnread ? 1 : 0,
    busy || isRecovering ? 1 : 0,
    isRecovering ? 1 : 0,
    isPendingRecovery ? 1 : 0,
    dotColor,
    c.status === "archived" ? 1 : 0,
    livePreview ? 1 : 0,
  ].join(":");
  const fullSig = `${structKey}|${c.title || ""}|${isActive ? 1 : 0}|${hasUnread ? c.unreadCount : 0}|${timeLabel}|${livePreview}|${c.lastMessagePreview?.text || ""}`;
  return {
    isActive,
    hasUnread,
    timeLabel,
    livePreview,
    structKey,
    fullSig,
  };
}

function updateCollabSidebarRowEl(el, c, { showMoveAction = false } = {}) {
  const mods = getWorkbenchModules();
  const meta = computeCollabSidebarRowMeta(c, { showMoveAction });
  if (el.dataset?.rowSig === meta.fullSig) return false;

  if (el.dataset?.rowStruct === meta.structKey) {
    const toggleCls = mods?.toggleClassIfChanged || ((n, cls, f) => { n.classList.toggle(cls, Boolean(f)); return true; });
    const setText = mods?.setTextIfChanged || ((n, t) => { if (n.textContent === t) return false; n.textContent = t; return true; });
    toggleCls(el, "active", meta.isActive);
    const rowBtn = el.querySelector(".thread-row");
    if (rowBtn) toggleCls(rowBtn, "active", meta.isActive);
    const titleEl = el.querySelector(".thread-row-title");
    if (titleEl) setText(titleEl, c.title || "");
    if (meta.hasUnread) {
      const badgeEl = el.querySelector(".thread-row-right .count-pill");
      if (badgeEl) setText(badgeEl, String(c.unreadCount));
    } else {
      const timeEl = el.querySelector(".thread-row-time");
      if (timeEl) setText(timeEl, meta.timeLabel);
    }
    const previewEl = el.querySelector(".thread-row-preview");
    if (previewEl) setText(previewEl, meta.livePreview);
    el.dataset.rowSig = meta.fullSig;
    return true;
  }

  const fresh = parseSingleElementFromHtml(renderCollabChatRowHtml(c, { showMoveAction }));
  if (!fresh) return false;
  el.className = fresh.className;
  el.innerHTML = fresh.innerHTML;
  if (el.dataset) {
    el.dataset.rowStruct = meta.structKey;
    el.dataset.rowSig = meta.fullSig;
  }
  return true;
}

function createCollabSidebarRowEl(c, { showMoveAction = false } = {}) {
  const meta = computeCollabSidebarRowMeta(c, { showMoveAction });
  const el = parseSingleElementFromHtml(renderCollabChatRowHtml(c, { showMoveAction }));
  if (el && el.dataset) {
    el.dataset.rowStruct = meta.structKey;
    el.dataset.rowSig = meta.fullSig;
  }
  return el;
}

function renderCollabSidebarWithKeyedPatch(collabListEl, collabFiltered, { hasWorkspaces = false } = {}) {
  const mods = getWorkbenchModules();
  if (!collabListEl || !mods?.patchKeyedList) return false;

  if (!hasWorkspaces) {
    if (!collabFiltered.length) {
      collabListEl.innerHTML = `<div class="cat-empty">点击上方「新建对话」开始</div>`;
      return true;
    }
    if (collabListEl.querySelector(".ws-groups-wrap") || collabListEl.querySelector(".cat-empty")) {
      collabListEl.innerHTML = "";
    }
    mods.patchKeyedList(collabListEl, collabFiltered, {
      keyAttr: "data-chat-key",
      getKey: (c) => c.id,
      createNode: (c) => createCollabSidebarRowEl(c, { showMoveAction: false }),
      updateNode: (node, c) => updateCollabSidebarRowEl(node, c, { showMoveAction: false }),
    });
    return true;
  }

  const grouped = new Map();
  for (const ws of state.workspaces) grouped.set(ws.id, []);
  const ungrouped = [];
  for (const c of collabFiltered) {
    const ws = resolveChatWorkspace(c);
    if (ws && grouped.has(ws.id)) grouped.get(ws.id).push(c);
    else ungrouped.push(c);
  }

  const groups = state.workspaces.map((ws) => {
    const chats = grouped.get(ws.id) || [];
    return { id: ws.id, ws, chats, isUngrouped: false };
  });
  if (ungrouped.length > 0) {
    groups.push({ id: "__ungrouped__", ws: null, chats: ungrouped, isUngrouped: true });
  }

  let wrap = collabListEl.querySelector(":scope > .ws-groups-wrap");
  if (!wrap) {
    collabListEl.innerHTML = `<div class="ws-groups-wrap"></div>`;
    wrap = collabListEl.querySelector(":scope > .ws-groups-wrap");
  }
  if (!wrap) return false;

  const buildGroupHeaderData = (entry) => {
    const chats = entry.chats;
    const isCollapsed = Boolean(state.collapsedWorkspaces?.[entry.id]);
    const wsBusy = chats.some((c) => Boolean(c.busy));
    const wsPendingQ = chats.reduce((acc, c) => acc + getChatPendingQuestionCount(c), 0);
    const wsUnread = chats.reduce((acc, c) => {
      const isCurrent =
        (state.activeView?.kind === "chat" && state.activeView.id === c.id) ||
        (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === c.id);
      return acc + (!isCurrent && c.unreadCount > 0 ? Number(c.unreadCount) || 0 : 0);
    }, 0);
    const activeChatsInWs = chats.filter((c) => c.status !== "archived").length;
    const shownCount = entry.isUngrouped ? chats.length : state.showArchivedChats ? chats.length : activeChatsInWs;
    const collapsedHint = isCollapsed
      ? wsPendingQ > 0
        ? `<span class="ws-collapsed-pending" title="${wsPendingQ} 个问题待确认"><span class="status-dot amber"></span>${wsPendingQ}</span>`
        : wsUnread > 0
          ? `<span class="count-pill accent">${wsUnread}</span>`
          : wsBusy
            ? `<span class="status-dot is-running"></span>`
            : ""
      : "";
    const metaRightHtml = `${collapsedHint}${shownCount > 0 ? `<span class="ws-count">${shownCount}</span>` : ""}`;
    return {
      isCollapsed,
      metaRightHtml,
      folderTip: entry.ws ? formatWorkspaceFoldersTooltip(entry.ws) : "",
      name: entry.isUngrouped ? "未分组 / 通用对话" : entry.ws.name,
    };
  };

  const syncWsGroupList = (groupEl, entry) => {
    const listEl = groupEl.querySelector(":scope > .ws-list");
    if (!listEl) return;
    if (!entry.chats.length) {
      if (!listEl.querySelector(".ws-empty")) {
        listEl.innerHTML = `<div class="ws-empty"><span>暂无对话</span><button type="button" class="ws-empty-new-btn" data-ws-new-chat="${esc(entry.id)}">+ 新建</button></div>`;
      }
      return;
    }
    const emptyEl = listEl.querySelector(".ws-empty");
    if (emptyEl) emptyEl.remove();
    mods.patchKeyedList(listEl, entry.chats, {
      keyAttr: "data-chat-key",
      getKey: (c) => c.id,
      createNode: (c) => createCollabSidebarRowEl(c, { showMoveAction: true }),
      updateNode: (node, c) => updateCollabSidebarRowEl(node, c, { showMoveAction: true }),
    });
  };

  mods.patchKeyedList(wrap, groups, {
    keyAttr: "data-ws-group-key",
    getKey: (entry) => entry.id,
    createNode: (entry) => {
      const h = buildGroupHeaderData(entry);
      const html = entry.isUngrouped
        ? `<div class="ws-group ws-ungrouped ${h.isCollapsed ? "collapsed" : ""}" data-ws-id="__ungrouped__">
            <div class="ws-header">
              <button type="button" class="ws-toggle" data-toggle-ws="__ungrouped__" aria-expanded="${!h.isCollapsed}">
                ${SVG.wsChevron}
                <span class="ws-name">未分组 / 通用对话</span>
                <span class="ws-meta-right">${h.metaRightHtml}</span>
              </button>
            </div>
            <div class="ws-list"></div>
          </div>`
        : `<div class="ws-group ${h.isCollapsed ? "collapsed" : ""}" data-ws-id="${esc(entry.id)}">
            <div class="ws-header">
              <button type="button" class="ws-toggle" data-toggle-ws="${esc(entry.id)}" title="${esc(h.folderTip)}" aria-expanded="${!h.isCollapsed}">
                <span class="ws-chevron-wrap" aria-hidden="true">${SVG.wsChevron}</span>
                <span class="ws-name">${esc(h.name)}</span>
                <span class="ws-meta-right">${h.metaRightHtml}</span>
              </button>
              <div class="ws-actions">
                <button type="button" class="ws-act-btn" data-ws-new-chat="${esc(entry.id)}" title="在「${esc(h.name)}」下新建协作对话" aria-label="在工作区下新建协作对话">${SVG.plus}</button>
                <button type="button" class="ws-act-btn" data-ws-edit="${esc(entry.id)}" title="管理工作区与多文件夹" aria-label="管理工作区">${SVG.gearSm}</button>
              </div>
            </div>
            <div class="ws-list"></div>
          </div>`;
      const groupEl = parseSingleElementFromHtml(html);
      if (groupEl) syncWsGroupList(groupEl, entry);
      return groupEl;
    },
    updateNode: (groupEl, entry) => {
      const h = buildGroupHeaderData(entry);
      mods.toggleClassIfChanged(groupEl, "collapsed", h.isCollapsed);
      const toggleBtn = groupEl.querySelector(":scope > .ws-header .ws-toggle");
      if (toggleBtn) {
        mods.setAttrIfChanged(toggleBtn, "aria-expanded", String(!h.isCollapsed));
        if (!entry.isUngrouped) mods.setAttrIfChanged(toggleBtn, "title", h.folderTip);
      }
      const nameEl = groupEl.querySelector(":scope > .ws-header .ws-name");
      if (nameEl) mods.setTextIfChanged(nameEl, h.name);
      const metaRightEl = groupEl.querySelector(":scope > .ws-header .ws-meta-right");
      if (metaRightEl && metaRightEl.innerHTML !== h.metaRightHtml) {
        metaRightEl.innerHTML = h.metaRightHtml;
      }
      syncWsGroupList(groupEl, entry);
      return true;
    },
  });

  return true;
}

function patchSingleCollabSidebarRow(chat) {
  if (!chat?.id) return false;
  const collabListEl = document.getElementById("sidebarListCollab");
  if (!collabListEl) return false;
  const escId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(chat.id) : String(chat.id).replace(/["\\]/g, "\\$&");
  const rowEl =
    collabListEl.querySelector(`.thread-item[data-chat-key="${escId}"]`) ||
    collabListEl.querySelector(`.thread-row[data-nav-kind="chat"][data-nav-id="${escId}"]`)?.closest(".thread-item");
  if (!rowEl) return false;
  const showMoveAction = Boolean(Array.isArray(state.workspaces) && state.workspaces.length > 0);
  const changed = updateCollabSidebarRowEl(rowEl, chat, { showMoveAction });
  if (changed) _lastCollabSidebarStructSig = "";
  return changed;
}

function hydrateCollabTimelineNode(node, chat, colWidth = 0) {
  if (!node || !chat) return;
  const ctrl = state.chatComposerCtrls.get(chat.id);
  bindWorkLogInteractions(node);
  bindImagePreviewClicks(node);
  bindChatRefClicks(node);
  bindWorkbenchChatLinks(node, chat.id);
  bindCollabMemberDrawer(node, chat, { onMention: ctrl?.insertMentionById || null });
  hydrateCollapsibleProse(node, chat.id, { colWidth });
  hydrateSystemPills(node, chat.id);
  hydrateMermaidInContainer(node);
}

function renderSingleCollabTimelineNodes(timeline, idx, ctx) {
  const item = timeline[idx];
  const prev = idx > 0 ? timeline[idx - 1] : null;
  const sliceRes = renderCollabTimelineItemsHtml({
    chat: ctx.chat,
    items: [item],
    members: ctx.members,
    memberById: ctx.memberById,
    activeBusyMembers: [],
    streamMode: ctx.streamMode,
    activeFilter: ctx.activeFilter,
    flatMainStream: Boolean(ctx.flatMainStream),
    inRoleDrawer: Boolean(ctx.inRoleDrawer),
    msgIdPrefix: ctx.msgIdPrefix || "gc-msg-",
    lastOwnerMsgId: ctx.lastOwnerMsgId,
    lastMemberMsgId: ctx.lastMemberMsgId,
    lastModeratorMsgId: ctx.lastModeratorMsgId,
    initPrevTs: Number(prev?.ts || 0),
    initPrevSenderId: prev?.kind === "member" ? prev.sender?.memberId || "" : "",
    initPrevKind: prev?.kind || "",
  });

  const tempHost = document.createElement("div");
  tempHost.innerHTML = sliceRes.html;
  const nodes = [...tempHost.children];
  const colWidth = Math.round(ctx.container?.querySelector(".gc-column")?.getBoundingClientRect?.().width || 0);
  for (const node of nodes) {
    hydrateCollabTimelineNode(node, ctx.chat, colWidth);
  }
  return { nodes, sliceRes };
}

function handleSseMemberProgressEvent(payload) {
  if (!payload || typeof payload !== "object") return false;
  const cid = String(payload.chatId || "").trim();
  if (!cid) return false;
  const localChat = state.chats.find((c) => c.id === cid);
  if (!localChat) return false;

  const mods = getWorkbenchModules();
  let changed = false;
  if (mods?.applyMemberProgress) {
    changed = mods.applyMemberProgress(localChat, payload);
  } else {
    const member = (localChat.members || []).find((m) => m && m.id === payload.memberId);
    if (member) {
      if (!member.runtime) member.runtime = { liveWorkLog: [] };
      if (payload.busy !== undefined) member.runtime.busy = Boolean(payload.busy);
      if (payload.progress !== undefined) member.runtime.progress = payload.progress;
      if (payload.activity !== undefined) member.runtime.lastActivity = payload.activity;
      if (payload.usage !== undefined) member.runtime.usage = payload.usage;
      const busyCount = (localChat.members || []).filter((m) => m?.runtime?.busy).length;
      if (localChat.busyCount !== undefined) localChat.busyCount = busyCount;
      if (localChat.busy !== undefined) localChat.busy = busyCount > 0;
      changed = true;
    }
  }
  if (!changed) return false;

  for (const { slotName, container } of getVisibleChatPanes(cid)) {
    const isModPayload = !payload.memberId || (() => {
      const m = (localChat.members || []).find((x) => x && x.id === payload.memberId);
      return !m || !m.role || m.role === "moderator";
    })();
    if (isModPayload && payload.busy && container.querySelector(".gc-column > .gc-empty")) {
      renderCollabChatPane(container, localChat, { slotName, isSecondary: slotName === "secondary" });
    } else {
      updateLiveAreaForSlot(slotName, container, { kind: "chat", id: cid });
    }
    if (typeof syncContextMeterForContainer === "function") {
      syncContextMeterForContainer(container, localChat);
    }
  }
  window.AgentWorkbench?.onChatUpdated?.(localChat);
  patchSingleCollabSidebarRow(localChat);
  return true;
}

function handleSseMessageAppendedEvent(payload) {
  if (!payload || typeof payload !== "object" || !payload.message) return false;
  const cid = String(payload.chatId || "").trim();
  if (!cid) return false;
  const localChat = state.chats.find((c) => c.id === cid);
  if (!localChat) {
    void refreshStateAfterReconnect?.({ force: false });
    return false;
  }

  const visiblePanes = getVisibleChatPanes(cid);
  const isViewing = visiblePanes.length > 0;
  const effectivePayload = { ...payload };
  if (isViewing && Number(effectivePayload.unreadCount || 0) > 0) {
    effectivePayload.unreadCount = 0;
    api(`/api/chats/${encodeURIComponent(cid)}/read`, { method: "POST" }).catch(() => {});
  }

  const mods = getWorkbenchModules();
  let res;
  if (mods?.applyMessageAppended) {
    res = mods.applyMessageAppended(localChat, effectivePayload);
  } else {
    if (!Array.isArray(localChat.timeline)) localChat.timeline = [];
    const idx = localChat.timeline.findIndex((m) => m && m.id === payload.message.id);
    if (idx >= 0) {
      localChat.timeline[idx] = payload.message;
      res = { inserted: false, replaced: true };
    } else {
      localChat.timeline.push(payload.message);
      res = { inserted: true, replaced: false };
    }
    if (effectivePayload.updatedAt) localChat.updatedAt = effectivePayload.updatedAt;
    if (effectivePayload.unreadCount !== undefined) localChat.unreadCount = effectivePayload.unreadCount;
    if (effectivePayload.lastMessagePreview !== undefined) localChat.lastMessagePreview = effectivePayload.lastMessagePreview;
  }

  const msg = payload.message;
  const mainFilterFn =
    typeof shouldShowInMainTimeline === "function"
      ? (ev) => shouldShowInMainTimeline(localChat, ev)
      : (ev) => ev?.kind !== "member" || !ev.sender?.role || ev.sender.role === "moderator";
  const showInMain = mainFilterFn(msg);

  if (res?.inserted && typeof markSubRoleUnreadIfHidden === "function") {
    markSubRoleUnreadIfHidden(localChat, msg);
  }

  for (const { slotName, container } of visiblePanes) {
    if (!showInMain) {
      if (typeof syncTopbarMembersPill === "function") {
        syncTopbarMembersPill(container, localChat);
      }
      window.WorkbenchAskUserQuestion?.syncHost?.(container, localChat, {
        api,
        showToast: typeof showToast === "function" ? showToast : () => {},
        onChatUpdated: (updatedChat) => {
          if (updatedChat && updatedChat.id) upsertChatInState(updatedChat);
        },
      });
      if (typeof syncPermissionDockForContainer === "function") {
        syncPermissionDockForContainer(container, localChat);
      }
      state.slotKeys[slotName] = computeViewRenderKey({ kind: "chat", id: cid });
      continue;
    }

    const fullTimeline = localChat.timeline || [];
    const filteredTimeline = fullTimeline.filter(mainFilterFn);
    const members = localChat.members || [];
    const memberById = new Map(members.map((m) => [m.id, m]));
    let lastOwnerMsgId = "";
    let lastMemberMsgId = "";
    let lastModeratorMsgId = "";
    for (let i = filteredTimeline.length - 1; i >= 0; i--) {
      const ev = filteredTimeline[i];
      if (!lastOwnerMsgId && ev.kind === "owner") lastOwnerMsgId = ev.id;
      if (!lastMemberMsgId && ev.kind === "member") lastMemberMsgId = ev.id;
      if (!lastModeratorMsgId && ev.kind === "member" && (!ev.sender?.role || ev.sender.role === "moderator")) {
        lastModeratorMsgId = ev.id;
      }
      if (lastOwnerMsgId && lastMemberMsgId && lastModeratorMsgId) break;
    }

    const prevMeta = container._gcRenderMeta;
    const col = container.querySelector(".gc-column");
    const scroller = container.querySelector("[data-timeline-scroll]");
    const wasAtBottom = !scroller || scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
    const itemIdx = filteredTimeline.findIndex((ev) => ev && ev.id === msg.id);
    const resolvedIdx = itemIdx >= 0 ? itemIdx : filteredTimeline.length - 1;
    const prevItem = resolvedIdx > 0 ? filteredTimeline[resolvedIdx - 1] : null;
    const needsSystemGroupRebuild = msg.kind === "system" && prevItem?.kind === "system";

    if (col && !col.querySelector(".gc-empty") && !needsSystemGroupRebuild) {
      const isModFn = (m) => Boolean(m && (!m.role || m.role === "moderator"));
      const activeBusyMembers =
        typeof getSortedBusyMembers === "function"
          ? getSortedBusyMembers(localChat, { onlyModerator: true, onlyActiveBubble: true }).filter(isModFn)
          : members.filter((m) => isModFn(m) && Boolean(m?.runtime?.busy));
      col.querySelectorAll("[data-live-member-slot]").forEach((el) => {
        const mid = el.getAttribute("data-live-member-slot");
        if (!activeBusyMembers.some((m) => m.id === mid)) {
          if (mid) {
            const escMid = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(mid) : mid.replace(/["\\]/g, "\\$&");
            col.querySelectorAll(`[data-live-slot-divider="${escMid}"]`).forEach((d) => d.remove());
          }
          el.remove();
        }
      });

      const escMsgId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(msg.id) : String(msg.id).replace(/["\\]/g, "\\$&");
      const existingMsgEl = res.replaced ? col.querySelector(`[data-msg-id="${escMsgId}"]`) : null;
      const { nodes, sliceRes } = renderSingleCollabTimelineNodes(filteredTimeline, resolvedIdx, {
        chat: localChat,
        members,
        memberById,
        streamMode: "full",
        activeFilter: "",
        flatMainStream: true,
        lastOwnerMsgId,
        lastMemberMsgId,
        lastModeratorMsgId,
        container,
      });
      if (existingMsgEl && existingMsgEl.parentNode) {
        const replacement =
          nodes.find((el) => el.getAttribute?.("data-msg-id") === msg.id) || nodes[nodes.length - 1];
        if (replacement) {
          existingMsgEl.parentNode.replaceChild(replacement, existingMsgEl);
        }
      } else {
        const anchor = col.querySelector("[data-live-stream]");
        for (const node of nodes) {
          col.insertBefore(node, anchor || null);
        }
      }
      if (prevMeta) {
        prevMeta.timelineIds = filteredTimeline.map((ev) => ev.id);
        prevMeta.lastTs = sliceRes.lastTs || Number(msg.ts || prevMeta.lastTs || 0);
        prevMeta.lastSenderId = sliceRes.lastSenderId || (msg.kind === "member" ? msg.sender?.memberId || "" : "");
        prevMeta.lastKind = sliceRes.lastKind || msg.kind || prevMeta.lastKind || "";
        prevMeta.lastItemSig = `${msg.actions?.length || 0}:${Array.isArray(msg.nextSteps) ? msg.nextSteps.length : 0}:${String(msg.text || "").length}:${Array.isArray(msg.workLog) ? msg.workLog.length : 0}:${msg.level || ""}:${msg.subtitle || ""}:${msg.meta?.askUserQuestionResponse?.questionPromptId || ""}`;
      }
      if (scroller && wasAtBottom && !shouldSuppressTimelineAutoScroll(container, "chat", cid)) {
        if (typeof setTimelineScrollTopProgrammatic === "function") {
          setTimelineScrollTopProgrammatic(scroller, scroller.scrollHeight, { toBottom: true });
        } else {
          scroller.scrollTop = scroller.scrollHeight;
        }
      }
      col.querySelectorAll(".gc-next-steps[data-next-steps-msg]").forEach((groupEl) => {
        const isLatest = Boolean(lastMemberMsgId && groupEl.getAttribute("data-next-steps-msg") === lastMemberMsgId);
        groupEl.classList.toggle("is-latest", isLatest);
        groupEl.classList.toggle("is-history", !isLatest);
      });
      if (typeof syncTopbarMembersPill === "function") {
        syncTopbarMembersPill(container, localChat);
      }
    } else {
      // Transition cleanly from empty state or regroup consecutive system messages
      renderCollabChatPane(container, localChat, { slotName, isSecondary: slotName === "secondary" });
    }

    state.slotKeys[slotName] = computeViewRenderKey({ kind: "chat", id: cid });
    state.liveRenderKeys[slotName] = "";
    updateLiveAreaForSlot(slotName, container, { kind: "chat", id: cid });
    window.WorkbenchAskUserQuestion?.syncHost?.(container, localChat, {
      api,
      showToast: typeof showToast === "function" ? showToast : () => {},
      onChatUpdated: (updatedChat) => {
        if (updatedChat && updatedChat.id) upsertChatInState(updatedChat);
      },
    });
    syncNextStepButtonsInContainer(container, cid);
    syncExpandAllButton(container);
    syncAttachedBarVisibility(container, localChat);
  }

  window.AgentWorkbench?.onChatUpdated?.(localChat);

  // Reorder sidebar smoothly via keyed patch when chat recency advances
  const prevOrder = state.chats.map((c) => c.id).join(",");
  state.chats.sort(compareCollabChatsDesc);
  const nextOrder = state.chats.map((c) => c.id).join(",");
  if (prevOrder !== nextOrder) {
    renderSidebar();
  } else if (!patchSingleCollabSidebarRow(localChat)) {
    renderSidebar();
  }
  return true;
}

function handleSseMessageUpdatedEvent(payload) {
  if (!payload || typeof payload !== "object") return false;
  const cid = String(payload.chatId || "").trim();
  const messageId = String(payload.messageId || payload.id || payload.patch?.id || "").trim();
  if (!cid || !messageId) return false;
  const localChat = state.chats.find((c) => c.id === cid);
  if (!localChat) return false;

  const mods = getWorkbenchModules();
  let changed = false;
  if (mods?.applyMessageUpdated) {
    changed = mods.applyMessageUpdated(localChat, payload);
  } else if (Array.isArray(localChat.timeline) && payload.patch && typeof payload.patch === "object") {
    const target = localChat.timeline.find((m) => m && m.id === messageId);
    if (target) {
      Object.assign(target, payload.patch);
      changed = true;
    }
  }
  if (!changed) return false;

  const updatedMsg = (localChat.timeline || []).find((m) => m && m.id === messageId);
  if (!updatedMsg) return true;

  const mainFilterFn =
    typeof shouldShowInMainTimeline === "function"
      ? (ev) => shouldShowInMainTimeline(localChat, ev)
      : (ev) => ev?.kind !== "member" || !ev.sender?.role || ev.sender.role === "moderator";
  const showInMain = mainFilterFn(updatedMsg);

  for (const { slotName, container } of getVisibleChatPanes(cid)) {
    if (showInMain) {
      const fullTimeline = localChat.timeline || [];
      const filteredTimeline = fullTimeline.filter(mainFilterFn);
      const members = localChat.members || [];
      const memberById = new Map(members.map((m) => [m.id, m]));
      let lastOwnerMsgId = "";
      let lastMemberMsgId = "";
      let lastModeratorMsgId = "";
      for (let i = filteredTimeline.length - 1; i >= 0; i--) {
        const ev = filteredTimeline[i];
        if (!lastOwnerMsgId && ev.kind === "owner") lastOwnerMsgId = ev.id;
        if (!lastMemberMsgId && ev.kind === "member") lastMemberMsgId = ev.id;
        if (!lastModeratorMsgId && ev.kind === "member" && (!ev.sender?.role || ev.sender.role === "moderator")) {
          lastModeratorMsgId = ev.id;
        }
        if (lastOwnerMsgId && lastMemberMsgId && lastModeratorMsgId) break;
      }

      const escMsgId = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(messageId) : messageId.replace(/["\\]/g, "\\$&");
      const existingEl = container.querySelector(`[data-msg-id="${escMsgId}"]`);
      if (existingEl && existingEl.parentNode) {
        const idx = filteredTimeline.findIndex((ev) => ev && ev.id === messageId);
        const scroller = container.querySelector("[data-timeline-scroll]");
        const prevScrollTop = scroller ? scroller.scrollTop : 0;
        const { nodes } = renderSingleCollabTimelineNodes(filteredTimeline, idx >= 0 ? idx : 0, {
          chat: localChat,
          members,
          memberById,
          streamMode: "full",
          activeFilter: "",
          flatMainStream: true,
          lastOwnerMsgId,
          lastMemberMsgId,
          lastModeratorMsgId,
          container,
        });
        const replacement =
          nodes.find((el) => el.getAttribute?.("data-msg-id") === messageId) || nodes[nodes.length - 1];
        if (replacement) {
          existingEl.parentNode.replaceChild(replacement, existingEl);
        }
        if (scroller) scroller.scrollTop = prevScrollTop;
      }
    }
    state.slotKeys[slotName] = computeViewRenderKey({ kind: "chat", id: cid });
  }
  window.AgentWorkbench?.onChatUpdated?.(localChat);
  return true;
}

function handleSseChatMetaDeltaEvent(payload) {
  if (!payload || typeof payload !== "object") return false;
  const cid = String(payload.chatId || "").trim();
  if (!cid) return false;
  const localChat = state.chats.find((c) => c.id === cid);
  if (!localChat) return false;

  const patch = payload.patch && typeof payload.patch === "object" ? { ...payload.patch } : { ...payload };
  delete patch.chatId;
  delete patch.timeline;
  if (payload.updatedAt !== undefined && patch.updatedAt === undefined) {
    patch.updatedAt = payload.updatedAt;
  }

  const visiblePanes = getVisibleChatPanes(cid);
  if (visiblePanes.length > 0 && Number(patch.unreadCount || 0) > 0) {
    patch.unreadCount = 0;
    api(`/api/chats/${encodeURIComponent(cid)}/read`, { method: "POST" }).catch(() => {});
  }

  const mods = getWorkbenchModules();
  const changed = mods?.applyChatMetaDelta ? mods.applyChatMetaDelta(localChat, patch) : (() => {
    let dirty = false;
    for (const [k, v] of Object.entries(patch)) {
      if (k === "timeline" || v === undefined) continue;
      if (localChat[k] !== v) {
        localChat[k] = v;
        dirty = true;
      }
    }
    return dirty;
  })();
  if (!changed) return false;

  for (const { slotName, container } of visiblePanes) {
    if (patch.title !== undefined) {
      const titleEl = container.querySelector(".topbar-title, [data-rename-chat]");
      if (titleEl) {
        const nextTitle = String(localChat.title || "");
        if (titleEl.textContent !== nextTitle) titleEl.textContent = nextTitle;
        titleEl.setAttribute("title", `${nextTitle}（点击重命名）`);
      }
    }
    if (typeof syncContextMeterForContainer === "function") {
      syncContextMeterForContainer(container, localChat);
    }
    if (typeof syncTopbarMembersPill === "function") {
      syncTopbarMembersPill(container, localChat);
    }
    if (
      patch.pinned === undefined &&
      patch.status === undefined &&
      patch.workspaceId === undefined &&
      patch.defaultCwd === undefined &&
      patch.permissionMode === undefined
    ) {
      state.slotKeys[slotName] = computeViewRenderKey({ kind: "chat", id: cid });
    }
  }
  window.AgentWorkbench?.onChatUpdated?.(localChat);

  const prevOrder = state.chats.map((c) => c.id).join(",");
  state.chats.sort(compareCollabChatsDesc);
  const nextOrder = state.chats.map((c) => c.id).join(",");
  if (prevOrder !== nextOrder || patch.pinned !== undefined || patch.status !== undefined || patch.workspaceId !== undefined) {
    renderSidebar();
  } else if (!patchSingleCollabSidebarRow(localChat)) {
    renderSidebar();
  }
  return true;
}

if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
  window.addEventListener("workbench:modules-ready", () => {
    if (sseClientId) {
      try { _focusReporter?.dispose?.(); } catch {}
      _focusReporter = null;
      reportActiveFocusToServer({ immediate: true });
    }
    if (state.settingsOpen && state.settingsTab === "monitor") {
      mountOrRefreshMonitorPerfHud();
    }
  });
}

function connectSse() {
  if (authRedirecting || pageUnloading) return;
  clearTimeout(sseReconnectTimer);
  if (sseSource) {
    try { sseSource.close(); } catch {}
    sseSource = null;
  }

  const es = new EventSource("/api/events?delta=1");
  sseSource = es;

  es.onopen = () => {
    if (sseSource !== es) return;
    const recovered = sseEverConnected && !sseConnected;
    sseConnected = true;
    sseEverConnected = true;
    sseReconnectAttempt = 0;
    setSseReconnectBanner(false);
    if (recovered) {
      getFocusReporter()?.reset?.();
      window.AgentWorkbench?.reconcileNativeBrowserActivity?.({ reason: "sse_reconnect" });
      void refreshStateAfterReconnect({ force: true });
    }
  };

  es.addEventListener("sse_hello", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      const nextId = String(payload?.clientId || payload?.id || "").trim();
      if (nextId) {
        sseClientId = nextId;
        getFocusReporter()?.reset?.();
        reportActiveFocusToServer({ immediate: true });
      }
    } catch {}
  });

  es.addEventListener("member_progress", (ev) => {
    try {
      handleSseMemberProgressEvent(JSON.parse(ev.data));
    } catch {}
  });

  es.addEventListener("message_appended", (ev) => {
    try {
      handleSseMessageAppendedEvent(JSON.parse(ev.data));
    } catch {}
  });

  es.addEventListener("message_updated", (ev) => {
    try {
      handleSseMessageUpdatedEvent(JSON.parse(ev.data));
    } catch {}
  });

  es.addEventListener("chat_meta_delta", (ev) => {
    try {
      handleSseChatMetaDeltaEvent(JSON.parse(ev.data));
    } catch {}
  });

  es.onerror = () => {
    if (sseSource !== es || pageUnloading || authRedirecting) return;
    sseConnected = false;
    const offline = navigator.onLine === false;
    setSseReconnectBanner(
      true,
      offline ? "网络已离线，恢复后将自动重连..." : "实时连接已断开，正在重连...",
      offline,
    );
    void probeAuthOnSseError(es);
    if (es.readyState === EventSource.CLOSED) {
      scheduleSseReconnect();
    }
  };

  es.addEventListener("status", (ev) => {
    try {
      state.status = JSON.parse(ev.data);
      if (state.status?.collab) state.collabSummary = state.status.collab;
      window.AgentWorkbench?.reconcileNativeBrowserActivity?.({
        status: state.status,
        reason: "status_event",
      });
      window.AgentWorkbench?.onStatusUpdate?.(state.status);
      window.WorkbenchLockedUse?.applySummary?.(
        state.status?.lockedUse,
        state.status?.workbenchActivity?.nativeDisplayState,
      );
      scheduleUiFlush({ status: true });
    } catch {}
  });

  es.addEventListener("workspaces_updated", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      const list = Array.isArray(payload?.workspaces)
        ? payload.workspaces
        : Array.isArray(payload)
          ? payload
          : null;
      if (list) applyWorkspacesFromServer(list);
    } catch {}
  });

  es.addEventListener("chat_updated", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      const chat = payload.chat;
      if (!chat) return;
      const isViewing =
        (state.activeView?.kind === "chat" && state.activeView.id === chat.id) ||
        (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === chat.id);
      if (isViewing && chat.unreadCount > 0) {
        chat.unreadCount = 0;
        api(`/api/chats/${encodeURIComponent(chat.id)}/read`, { method: "POST" }).catch(() => {});
      }
      upsertChatInState(chat, { defer: true });
      if (isViewing && typeof window.WorkbenchAskUserQuestion?.syncHost === "function") {
        const auqOpts = {
          api,
          showToast,
          onChatUpdated: (updatedChat) => {
            if (updatedChat && updatedChat.id) upsertChatInState(updatedChat);
          },
        };
        if (state.activeView?.kind === "chat" && state.activeView.id === chat.id) {
          window.WorkbenchAskUserQuestion.syncHost(document.getElementById("primaryPane"), chat, auqOpts);
        }
        if (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === chat.id) {
          window.WorkbenchAskUserQuestion.syncHost(document.getElementById("secondaryPane"), chat, auqOpts);
        }
      }
      if (isViewing) {
        if (state.activeView?.kind === "chat" && state.activeView.id === chat.id) {
          syncPermissionDockForContainer(document.getElementById("primaryPane"), chat);
          syncContextMeterForContainer(document.getElementById("primaryPane"), chat);
          syncFailedMessageRetryButtons(document.getElementById("primaryPane"), chat);
        }
        if (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === chat.id) {
          syncPermissionDockForContainer(document.getElementById("secondaryPane"), chat);
          syncContextMeterForContainer(document.getElementById("secondaryPane"), chat);
          syncFailedMessageRetryButtons(document.getElementById("secondaryPane"), chat);
        }
      }
      window.WorkbenchInboxPanel?.handleEvent?.({ type: "chat_updated", chatId: chat.id, chat });
    } catch {}
  });

  es.addEventListener("context_compacting", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      const cid = String(payload?.chatId || "").trim();
      if (!cid) return;
      const localChat = state.chats.find((c) => c.id === cid);
      if (!localChat) return;
      const nextMode = String(payload.mode || "manual").trim().toLowerCase() === "auto" ? "auto" : "manual";
      localChat.compacting = true;
      localChat.compactingMode = nextMode;
      if (localChat.usage && typeof localChat.usage === "object") {
        localChat.usage = { ...localChat.usage, compacting: true, compactingMode: nextMode };
      }
      if (state.activeView?.kind === "chat" && state.activeView.id === cid) {
        syncContextMeterForContainer(document.getElementById("primaryPane"), localChat);
      }
      if (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === cid) {
        syncContextMeterForContainer(document.getElementById("secondaryPane"), localChat);
      }
    } catch {}
  });

  es.addEventListener("context_compacted", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      const cid = String(payload?.chatId || payload?.chat?.id || "").trim();
      if (!cid) return;
      state.compactingChats.delete(cid);
      if (payload?.chat && typeof payload.chat === "object") {
        upsertChatInState(payload.chat, { defer: true });
      }
      const targetChat = payload?.chat || state.chats.find((c) => c.id === cid);
      if (targetChat) {
        if (!payload?.chat) {
          targetChat.compacting = false;
          targetChat.compactingMode = "";
          if (targetChat.usage && typeof targetChat.usage === "object") {
            targetChat.usage = { ...targetChat.usage, compacting: false, compactingMode: "" };
          }
        }
        if (state.activeView?.kind === "chat" && state.activeView.id === cid) {
          syncContextMeterForContainer(document.getElementById("primaryPane"), targetChat);
        }
        if (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === cid) {
          syncContextMeterForContainer(document.getElementById("secondaryPane"), targetChat);
        }
      }
    } catch {}
  });

  es.addEventListener("chat_removed", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      removeChatFromLocalState(payload.chatId);
    } catch {}
  });

  es.addEventListener("audit", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (payload.type === "cleared") {
        state.audit = [];
        state.autoReplyHistoryCache.clear();
        state.selectedAuditId = null;
        if (state.settingsOpen && state.settingsTab === "audit") {
          renderAudit();
        } else {
          const badge = document.getElementById("auditCountBadge");
          if (badge) badge.textContent = "0";
        }
        scheduleAutoReplyChatsReload();
        return;
      }
      const entry = payload.entry;
      if (!entry) return;
      if (entry.sessionId && state.autoReplyHistoryCache.has(entry.sessionId)) {
        const cached = state.autoReplyHistoryCache.get(entry.sessionId);
        const cIdx = cached.findIndex((e) => e.id === entry.id);
        if (cIdx >= 0) cached[cIdx] = entry;
        else cached.push(entry);
      }
      const idx = state.audit.findIndex((e) => e.id === entry.id);
      if (idx >= 0) state.audit[idx] = entry;
      else state.audit.unshift(entry);
      if (state.audit.length > 300) state.audit.pop();
      if (!(state.settingsOpen && state.settingsTab === "audit")) {
        const badge = document.getElementById("auditCountBadge");
        if (badge) badge.textContent = String(state.audit.length);
      }
      const patchRes = patchAutoReplyChatsFromAuditEntry(entry, payload);
      scheduleUiFlush({
        sidebar: patchRes.found,
        workspace: patchRes.found,
        audit: state.settingsOpen && state.settingsTab === "audit",
      });
      if (patchRes.needsReload) {
        scheduleAutoReplyChatsReload();
      }
    } catch {}
  });

  es.addEventListener("log", (ev) => {
    try {
      appendLog(JSON.parse(ev.data));
    } catch {}
  });

  es.addEventListener("preview_server", (ev) => {
    try {
      window.AgentWorkbench?.onPreviewServerEvent?.(JSON.parse(ev.data));
    } catch {}
  });

  es.addEventListener("resource_updated", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      const targetChat = payload?.chatId ? state.chats.find((c) => c.id === payload.chatId) : null;
      if (targetChat) {
        if (Array.isArray(payload.resources)) {
          targetChat.resources = payload.resources;
        } else if (payload.removedId && Array.isArray(targetChat.resources)) {
          targetChat.resources = targetChat.resources.filter((r) => r && r.id !== payload.removedId);
        } else if (payload.resource && typeof payload.resource === "object") {
          if (!Array.isArray(targetChat.resources)) targetChat.resources = [];
          const idx = targetChat.resources.findIndex((r) => r && r.id === payload.resource.id);
          if (idx >= 0) targetChat.resources[idx] = payload.resource;
          else targetChat.resources.unshift(payload.resource);
        }
      }
      window.AgentWorkbench?.onResourceUpdatedEvent?.(payload);
      if (targetChat) syncChatWorkbenchBadgeInDom(targetChat);
    } catch {}
  });

  es.addEventListener("browser_cmd", (ev) => {
    try {
      // Never let a mobile/remote non-native browser steal desktop WKWebView automation commands
      if (!isNativeDesktopApp() && isRemoteOrMobileClient()) return;
      void window.AgentWorkbench?.handleBrowserCommand?.(JSON.parse(ev.data));
    } catch {}
  });

  es.addEventListener("browser_telemetry", (ev) => {
    try {
      window.AgentWorkbench?.onBrowserTelemetryEvent?.(JSON.parse(ev.data));
    } catch {}
  });

  es.addEventListener("browser_native_activity", (ev) => {
    try {
      window.AgentWorkbench?.onNativeBrowserActivityEvent?.(JSON.parse(ev.data));
    } catch {}
  });

  es.addEventListener("browser_watch_updated", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      if (typeof window.AgentWorkbench?.onBrowserWatchUpdatedEvent === "function") {
        window.AgentWorkbench.onBrowserWatchUpdatedEvent(payload);
      } else {
        window.WorkbenchBrowserWatchUI?.applyEvent?.(payload);
      }
      const cid = String(payload?.chatId || payload?.watch?.chatId || "").trim();
      if (cid) {
        const latest =
          typeof window.WorkbenchBrowserWatchUI?.getActiveWatches === "function"
            ? window.WorkbenchBrowserWatchUI.getActiveWatches(cid)
            : Array.isArray(payload?.activeWatches)
              ? payload.activeWatches
              : null;
        if (Array.isArray(latest)) {
          syncLocalChatCachedWatches(cid, latest);
        }
      }
    } catch {}
  });

  es.addEventListener("memory_updated", (ev) => {
    try {
      window.WorkbenchMemoryPanel?.onMemoryUpdatedEvent?.(JSON.parse(ev.data));
    } catch {}
  });

  es.addEventListener("memory_distill_status", (ev) => {
    try {
      window.WorkbenchMemoryPanel?.onDistillStatusEvent?.(JSON.parse(ev.data));
    } catch {}
  });

  // Terminal PTY live stream events
  const forwardTerminalEvent = (type) => (ev) => {
    try {
      const data = JSON.parse(ev.data);
      window.WorkbenchTerminalTab?.handleEvent?.({ type, ...data });
    } catch {}
  };
  es.addEventListener("terminal_output", forwardTerminalEvent("terminal_output"));
  es.addEventListener("terminal_exit", forwardTerminalEvent("terminal_exit"));

  // Automation engine events
  const forwardAutomationEvent = (type) => (ev) => {
    try {
      const data = JSON.parse(ev.data);
      window.WorkbenchAutomationsPanel?.handleEvent?.({ type, ...data });
      const hasExplicitActiveCount =
        data?.activeCount != null &&
        data?.activeCount !== "" &&
        Number.isFinite(Number(data.activeCount));
      if (hasExplicitActiveCount) {
        syncSidebarAutomationsPill(Number(data.activeCount));
      } else if (typeof window.WorkbenchAutomationsPanel?.getActiveCount === "function") {
        syncSidebarAutomationsPill(window.WorkbenchAutomationsPanel.getActiveCount());
      }
      if (type === "automation_run_finished") {
        const runStatus = String(data?.run?.status || "").trim().toLowerCase();
        const isFailed =
          data?.ok === false ||
          runStatus === "error" ||
          runStatus === "failed" ||
          runStatus === "interrupted";
        const taskName = String(data?.task?.name || data?.name || data?.taskId || "定时任务").trim();
        window.WorkbenchInboxPanel?.handleEvent?.({
          type: isFailed ? "automation_run_failed" : type,
          ...data,
        });
        const panelHandledToast = Boolean(
          window.WorkbenchAutomationsPanel?.handleEvent &&
            data?.task?.name &&
            !(isFailed && data?.ok !== false && runStatus !== "error"),
        );
        if (!panelHandledToast) {
          if (isFailed) {
            const errDetail = String(data?.run?.error || data?.error || "").trim();
            showToast(`定时任务「${taskName}」执行失败${errDetail ? `: ${errDetail}` : ""}`, true);
          } else {
            showToast(`定时任务「${taskName}」执行完成`);
          }
        }
      } else if (type === "automation_run_failed" || type === "automation_failed") {
        window.WorkbenchInboxPanel?.handleEvent?.({ type, ...data });
      }
    } catch {}
  };
  for (const autoEvType of [
    "automation_created",
    "automation_updated",
    "automation_deleted",
    "automation_run_started",
    "automation_run_finished",
    "automation_run_completed",
    "automation_run_failed",
    "automation_status",
  ]) {
    es.addEventListener(autoEvType, forwardAutomationEvent(autoEvType));
  }

  // Inbox aggregation events
  const forwardInboxEvent = (type) => (ev) => {
    try {
      const data = JSON.parse(ev.data);
      window.WorkbenchInboxPanel?.handleEvent?.({ type, ...data });
      const snap = data?.snapshot || data?.payload || data;
      if (snap && (Array.isArray(snap.items) || snap.badgeCount !== undefined || snap.total !== undefined)) {
        const badgeCount = resolveInboxBadgeCount(snap);
        if (badgeCount !== null) syncSidebarInboxBadge(badgeCount);
        if (Array.isArray(snap.items)) notifyNativeDesktopForInboxItems(snap.items);
      } else {
        const panelBadge = resolveInboxBadgeCount(null);
        if (panelBadge !== null) syncSidebarInboxBadge(panelBadge);
      }
    } catch {}
  };
  es.addEventListener("inbox_updated", forwardInboxEvent("inbox_updated"));
  es.addEventListener("inbox_snapshot", forwardInboxEvent("inbox_snapshot"));
  es.addEventListener("inbox_item_dismissed", forwardInboxEvent("inbox_item_dismissed"));
  es.addEventListener("inbox_item_undismissed", forwardInboxEvent("inbox_item_undismissed"));
  es.addEventListener("inbox_batch_dismissed", forwardInboxEvent("inbox_batch_dismissed"));
  es.addEventListener("inbox_chat_seen", forwardInboxEvent("inbox_chat_seen"));

  // Permission approval gateway events
  const handlePermissionSse = (type) => (ev) => {
    try {
      const data = JSON.parse(ev.data);
      const cid = String(data?.chatId || data?.request?.chatId || "").trim();
      if (data?.chat && data.chat.id) {
        upsertChatInState(data.chat, { defer: false });
      } else if (cid) {
        const localChat = state.chats.find((c) => c.id === cid);
        if (localChat) {
          const cur = Array.isArray(localChat.pendingPermissions) ? [...localChat.pendingPermissions] : [];
          if (type === "permission_requested" && data?.request?.id) {
            if (!cur.some((p) => p && p.id === data.request.id)) {
              cur.push(data.request);
              localChat.pendingPermissions = cur;
            }
          } else if (type === "permission_decided" || type === "permission_timeout") {
            const rid = String(data?.reqId || data?.request?.id || "");
            if (rid) localChat.pendingPermissions = cur.filter((p) => p && p.id !== rid);
          } else if (type === "permission_cancelled") {
            localChat.pendingPermissions = [];
          }
          if (state.activeView?.kind === "chat" && state.activeView.id === cid) {
            syncPermissionDockForContainer(document.getElementById("primaryPane"), localChat);
          }
          if (state.splitView && state.secondaryView?.kind === "chat" && state.secondaryView.id === cid) {
            syncPermissionDockForContainer(document.getElementById("secondaryPane"), localChat);
          }
          renderSidebar();
        }
      }
      if (type === "permission_requested" && data?.request?.id) {
        notifyNativeDesktopForInboxItems([
          {
            id: `perm:${data.request.id}`,
            type: "pending_approval",
            priority: "critical",
            title: `高危操作待审批 (${data.request.memberLabel || "助手"})`,
            summary: data.request.summary || data.request.reason || "等待人工确认",
            chatId: cid,
          },
        ]);
      }
      window.WorkbenchInboxPanel?.handleEvent?.({ type, ...data });
    } catch {}
  };
  for (const permEvType of [
    "permission_requested",
    "permission_decided",
    "permission_timeout",
    "permission_cancelled",
  ]) {
    es.addEventListener(permEvType, handlePermissionSse(permEvType));
  }

  es.addEventListener("locked_use_updated", (ev) => {
    try {
      const payload = JSON.parse(ev.data);
      window.WorkbenchLockedUse?.applyStatus?.(payload);
    } catch {}
  });
}

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") {
    sseHiddenSince = Date.now();
    return;
  }
  if (document.visibilityState === "visible" && !authRedirecting && !pageUnloading) {
    const hiddenMs = sseHiddenSince ? Date.now() - sseHiddenSince : 0;
    sseHiddenSince = 0;
    const staleSse =
      !sseSource ||
      sseSource.readyState === EventSource.CLOSED ||
      (!sseConnected && hiddenMs > 10000);
    if (staleSse) {
      connectSse();
    }
    void refreshStateAfterReconnect({ force: hiddenMs > 3000 });
  }
});

window.addEventListener("online", () => {
  if (authRedirecting || pageUnloading) return;
  if (!sseSource || sseSource.readyState !== EventSource.OPEN) {
    connectSse();
  }
  void refreshStateAfterReconnect({ force: true });
});

window.addEventListener("offline", () => {
  if (authRedirecting || pageUnloading) return;
  sseConnected = false;
  setSseReconnectBanner(true, "网络已离线，恢复后将自动重连...", true);
});

// ==================== Global Event Bindings ====================

function bindEvents() {
  document.getElementById("btnToggleSidebar")?.addEventListener("click", () => toggleDesktopSidebar());
  document.getElementById("btnToggleTheme")?.addEventListener("click", toggleTheme);
  window.addEventListener("pageshow", (ev) => {
    if (ev?.persisted) {
      syncBrowserThemeChrome(state.theme, { refreshMeta: true });
    }
  });

  const handleNativeFullscreenEvent = (ev) => {
    syncNativeMacWindowClasses(extractNativeFullscreenFlag(ev));
    requestAnimationFrame(() => window.AgentWorkbench?.syncNativeBrowserBounds?.({ force: true }));
  };
  window.addEventListener("workbench-native-fullscreen", handleNativeFullscreenEvent);
  document.addEventListener("workbench-native-fullscreen", handleNativeFullscreenEvent);

  document.addEventListener("mousedown", (ev) => {
    if (ev.button !== 0 || ev.ctrlKey || ev.detail > 1) return;
    if (!hasNativeMacTitlebar()) return;
    if (!isWindowDragTarget(ev.target)) return;
    postNativeWindowMessage({ action: "windowStartDrag" });
  });

  document.addEventListener("dblclick", (ev) => {
    if (ev.button !== 0) return;
    if (!hasNativeMacTitlebar()) return;
    if (!isWindowDragTarget(ev.target)) return;
    postNativeWindowMessage({ action: "windowToggleZoom" });
  });

  const workbenchPaneEl = document.getElementById("workbenchPane");
  if (workbenchPaneEl && typeof MutationObserver !== "undefined") {
    const wbDragObserver = new MutationObserver(() => ensureWorkbenchDragRegions());
    wbDragObserver.observe(workbenchPaneEl, { childList: true });
  }
  document.getElementById("btnToggleNoiseGroups")?.addEventListener("click", () => {
    setHideNoiseGroups(!state.hideNoiseGroups);
  });
  document.getElementById("btnToggleArchivedChats")?.addEventListener("click", () => {
    state.showArchivedChats = !state.showArchivedChats;
    savePref("workbench_show_archived", state.showArchivedChats);
    renderSidebar();
  });
  document.getElementById("prefExpandTraces")?.addEventListener("change", (ev) => {
    setExpandTraces(ev.target.checked);
  });
  document.getElementById("prefHideNoiseGroups")?.addEventListener("change", (ev) => {
    setHideNoiseGroups(ev.target.checked);
  });

  document.getElementById("btnOpenGlobalSearch")?.addEventListener("click", () => {
    closeMobileDrawer();
    window.WorkbenchGlobalSearch?.open?.();
  });

  document.getElementById("sidebarBackdrop")?.addEventListener("click", closeMobileDrawer);
  document.getElementById("btnCloseMobileDrawer")?.addEventListener("click", closeMobileDrawer);
  document.getElementById("workspaceMain")?.addEventListener("click", (ev) => {
    if (ev.target.closest("[data-mobile-nav-toggle]")) {
      toggleMobileDrawer();
      return;
    }
    if (ev.target.closest("[data-expand-sidebar]")) {
      toggleDesktopSidebar(false);
    }
  });
  document.addEventListener("click", (ev) => {
    const insideWrap = ev.target instanceof Element ? ev.target.closest("[data-topbar-more-wrap], [data-ws-popover-wrap]") : null;
    closeAllTopbarMoreMenus({ exceptWrap: insideWrap });
    if (
      state.openQueuePopover &&
      ev.target instanceof Element &&
      !ev.target.closest("[data-queue-popover]") &&
      !ev.target.closest("[data-open-queue-popover]")
    ) {
      closeQueuePopover();
    }
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && closeAllTopbarMoreMenus({ restoreFocus: true })) {
      ev.stopPropagation();
    }
  });
  window.addEventListener("resize", () => closeAllTopbarMoreMenus());
  document.getElementById("btnSseReconnectNow")?.addEventListener("click", () => {
    setSseReconnectBanner(true, "正在重新连接...", false);
    connectSse();
    void refreshStateAfterReconnect({ force: true });
  });

  if (typeof window.matchMedia === "function") {
    const mobileMq = window.matchMedia("(max-width: 900px)");
    const handleViewportChange = (ev) => {
      if (ev.matches) {
        if (state.splitView) {
          state.splitView = false;
          state.secondaryView = null;
          renderSidebar();
          renderWorkspace({ force: true });
        }
      } else {
        closeMobileDrawer();
      }
    };
    if (typeof mobileMq.addEventListener === "function") {
      mobileMq.addEventListener("change", handleViewportChange);
    } else if (typeof mobileMq.addListener === "function") {
      mobileMq.addListener(handleViewportChange);
    }
  }

  // Sync iOS/iPadOS software keyboard height via visualViewport without introducing
  // 100dvh bottom chin gaps when the keyboard is closed.
  if (window.visualViewport) {
    const rootEl = document.documentElement;
    const isTouchOrNarrow = () =>
      isMobileViewport() ||
      (typeof window.matchMedia === "function" && window.matchMedia("(any-pointer: coarse), (pointer: coarse)").matches);
    const isEditableElement = (el) => {
      if (!el || el.nodeType !== 1) return false;
      const tag = el.tagName;
      return tag === "TEXTAREA" || tag === "INPUT" || el.isContentEditable;
    };
    let baselineWidth = Math.round(window.visualViewport.width || window.innerWidth || 0);
    let baselineHeight = Math.round(
      Math.max(window.visualViewport.height || 0, window.innerHeight || 0, rootEl.clientHeight || 0),
    );
    let wasKeyboardOpen = false;
    let resyncTimers = [];

    const clearResyncTimers = () => {
      for (const t of resyncTimers) clearTimeout(t);
      resyncTimers = [];
    };

    const syncVisualViewport = () => {
      if (!isTouchOrNarrow()) {
        rootEl.style.removeProperty("--app-height");
        rootEl.style.removeProperty("--app-offset-top");
        rootEl.classList.remove("keyboard-open");
        wasKeyboardOpen = false;
        return;
      }
      const vv = window.visualViewport;
      const vvW = Math.round(vv.width || window.innerWidth || 0);
      const vvH = Math.round(vv.height || 0);
      const vvTop = Math.max(0, Math.round(vv.offsetTop || 0));
      const innerH = Math.round(window.innerHeight || rootEl.clientHeight || 0);

      if (vvH <= 100) return;

      // Reset height baseline when device rotates / viewport width changes significantly
      if (Math.abs(vvW - baselineWidth) > 40) {
        baselineWidth = vvW;
        baselineHeight = Math.max(vvH, innerH);
      } else if (!isEditableElement(document.activeElement)) {
        baselineHeight = Math.max(baselineHeight, vvH, innerH);
      } else {
        baselineHeight = Math.max(baselineHeight, innerH);
      }

      const layoutH = Math.max(baselineHeight, innerH);
      const shrinkFromLayout = layoutH - vvH;
      const shrinkFromInner = innerH - vvH;
      const keyboardOpen = (shrinkFromLayout > 90 || shrinkFromInner > 90) && (vv.scale || 1) <= 1.05;

      if (keyboardOpen) {
        rootEl.style.setProperty("--app-height", `${vvH}px`);
        rootEl.style.setProperty("--app-offset-top", `${vvTop}px`);
        rootEl.classList.add("keyboard-open");
        if (!wasKeyboardOpen) {
          wasKeyboardOpen = true;
          // Keep latest chat messages scrolled into view above the lifted composer
          requestAnimationFrame(() => {
            const activePane = document.getElementById("primaryPane");
            const scroller = activePane?.querySelector(".chat-scroll");
            if (scroller) {
              const distFromBottom = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight;
              if (distFromBottom < 420) scroller.scrollTop = scroller.scrollHeight;
            }
          });
        }
      } else if (shrinkFromInner > 4 && (vv.scale || 1) <= 1.05) {
        // Minor toolbar height delta (e.g. Safari chrome transition): match visual viewport cleanly
        rootEl.style.setProperty("--app-height", `${vvH}px`);
        rootEl.style.setProperty("--app-offset-top", `${vvTop}px`);
        rootEl.classList.remove("keyboard-open");
        wasKeyboardOpen = false;
      } else {
        // Keyboard closed & full viewport visible: let fixed shell span 100% edge-to-edge (zero chin gap)
        rootEl.style.removeProperty("--app-height");
        rootEl.style.removeProperty("--app-offset-top");
        rootEl.classList.remove("keyboard-open");
        wasKeyboardOpen = false;
        if (window.scrollY !== 0) window.scrollTo(0, 0);
      }
    };

    const scheduleResyncBurst = () => {
      clearResyncTimers();
      syncVisualViewport();
      for (const ms of [60, 180, 350, 520]) {
        resyncTimers.push(setTimeout(syncVisualViewport, ms));
      }
    };

    window.visualViewport.addEventListener("resize", syncVisualViewport);
    window.visualViewport.addEventListener("scroll", syncVisualViewport);
    window.addEventListener("resize", syncVisualViewport);
    window.addEventListener("orientationchange", () => {
      baselineHeight = 0;
      scheduleResyncBurst();
    });
    document.addEventListener("focusin", (ev) => {
      if (isTouchOrNarrow() && isEditableElement(ev.target)) {
        scheduleResyncBurst();
      }
    });
    document.addEventListener("focusout", (ev) => {
      if (isTouchOrNarrow() && isEditableElement(ev.target)) {
        scheduleResyncBurst();
      }
    });
    syncVisualViewport();
  }

  document.getElementById("sidebarCategories").addEventListener("click", (ev) => {
    if (ev.target.closest(".thread-row-rename-input, .is-renaming")) {
      return;
    }
    const moveBtn = ev.target.closest("[data-move-chat-ws]");
    if (moveBtn) {
      ev.stopPropagation();
      openMoveChatWorkspaceModal(moveBtn.getAttribute("data-move-chat-ws") || "");
      return;
    }
    const wsNewBtn = ev.target.closest("[data-ws-new-chat]");
    if (wsNewBtn) {
      ev.stopPropagation();
      openNewChatHome({ workspaceId: wsNewBtn.getAttribute("data-ws-new-chat") || "" });
      return;
    }
    const wsEditBtn = ev.target.closest("[data-ws-edit]");
    if (wsEditBtn) {
      ev.stopPropagation();
      openWorkspaceModal({ workspaceId: wsEditBtn.getAttribute("data-ws-edit") || "" });
      return;
    }
    const wsToggleBtn = ev.target.closest("[data-toggle-ws]");
    if (wsToggleBtn) {
      ev.stopPropagation();
      toggleWorkspaceCollapsed(wsToggleBtn.getAttribute("data-toggle-ws") || "");
      return;
    }
    const btn = ev.target.closest("[data-nav-kind]");
    if (!btn) return;
    navigateTo(
      { kind: btn.getAttribute("data-nav-kind"), id: btn.getAttribute("data-nav-id") },
      { force: true },
    );
  });

  window.WorkbenchSidebarContextMenu?.init?.({
    containerEl: document.getElementById("sidebarCategories"),
    scrollEl: document.getElementById("sidebarCategories"),
    getCollabChat: (chatId) => state.chats.find((c) => c.id === chatId) || null,
    getAutoReplySession: (sessionId) => getMergedAutoReplyChats().find((c) => c.sessionId === sessionId) || null,
    getWorkspaceName: (chat) => {
      if (!Array.isArray(state.workspaces) || !state.workspaces.length) return "";
      const ws = resolveChatWorkspace(chat);
      return ws ? ws.name : "未分组";
    },
    onBeforeOpen: () => {
      closeAllTopbarMoreMenus();
      if (state.openQueuePopover) closeQueuePopover();
    },
    onAction: (actionId, ctx) => {
      if (ctx.kind === "chat") {
        const chat = state.chats.find((c) => c.id === ctx.id) || ctx.chat;
        if (!chat) return;
        switch (actionId) {
          case "split":
            openInSplitView({ kind: "chat", id: chat.id });
            break;
          case "mark_read":
            void markCollabChatRead(chat.id);
            break;
          case "rename":
            startSidebarInlineRename(chat.id);
            break;
          case "toggle_pin":
            void togglePinCollabChat(chat.id);
            break;
          case "move_workspace":
            openMoveChatWorkspaceModal(chat.id);
            break;
          case "copy_title":
            void copySidebarTextWithToast(chat.title || "", "对话标题");
            break;
          case "copy_id":
            void copySidebarTextWithToast(chat.id || "", "对话 ID");
            break;
          case "copy_preview_url": {
            const url = window.WorkbenchSidebarContextMenu?.resolveChatPreviewUrl?.(chat) || "";
            void copySidebarTextWithToast(url, "预览链接");
            break;
          }
          case "distill_memory":
            void window.WorkbenchMemoryPanel?.distillChat?.(chat.id, {
              force: Boolean(ctx.event?.shiftKey),
            });
            break;
          case "toggle_archive":
            void toggleArchiveCollabChat(chat.id);
            break;
          case "delete":
            void deleteCollabChat(chat.id);
            break;
          default:
            break;
        }
        return;
      }

      if (ctx.kind === "autoreply") {
        const session = getMergedAutoReplyChats().find((c) => c.sessionId === ctx.id) || ctx.session;
        if (!session) return;
        switch (actionId) {
          case "split":
            openInSplitView({ kind: "autoreply", id: session.sessionId });
            break;
          case "clear_cooldown":
            void clearAutoReplyCooldown(session.sessionId);
            break;
          case "escalate":
            void escalateAutoReplySession(session);
            break;
          case "copy_name":
            void copySidebarTextWithToast(session.sessionTitle || session.sessionId || "", "会话名称");
            break;
          case "copy_id":
            void copySidebarTextWithToast(session.sessionId || "", "会话 ID");
            break;
          default:
            break;
        }
      }
    },
  });

  document.getElementById("btnNewWorkspace")?.addEventListener("click", () => openWorkspaceModal());

  // Workspace Create / Edit Modal bindings
  document.getElementById("wsModalColorDots")?.addEventListener("click", (ev) => {
    const dot = ev.target.closest("[data-ws-pick-color]");
    if (!dot) return;
    state.workspaceModal.color = dot.getAttribute("data-ws-pick-color") || "";
    renderWorkspaceModal();
  });
  document.getElementById("wsModalFolderList")?.addEventListener("click", (ev) => {
    const rmBtn = ev.target.closest("[data-ws-remove-folder]");
    if (!rmBtn) return;
    const targetPath = rmBtn.getAttribute("data-ws-remove-folder") || "";
    state.workspaceModal.folders = state.workspaceModal.folders.filter((p) => p !== targetPath);
    renderWorkspaceModal();
  });
  document.getElementById("btnWsPickFolders")?.addEventListener("click", () => void pickFoldersForWorkspaceModal());
  document.getElementById("btnWsAddManualFolders")?.addEventListener("click", addManualFoldersFromInput);
  const wsManualInput = document.getElementById("wsFolderManualInput");
  wsManualInput?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      addManualFoldersFromInput();
    }
  });
  wsManualInput?.addEventListener("paste", (ev) => {
    const pasted = ev.clipboardData?.getData("text") || "";
    if (/[\r\n]/.test(pasted)) {
      ev.preventDefault();
      const paths = parseManualFolderPaths(pasted);
      if (paths.length) {
        const added = appendDraftFoldersToWorkspaceModal(paths);
        showToast(added > 0 ? `已粘贴添加 ${added} 个文件夹` : "粘贴的文件夹均已在列表中");
      }
    }
  });
  document.getElementById("wsModalName")?.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      void saveWorkspaceModal();
    }
  });
  document.getElementById("btnWsSave")?.addEventListener("click", () => void saveWorkspaceModal());
  document.getElementById("btnWsDelete")?.addEventListener("click", () => void deleteWorkspaceFromModal());

  // Move Chat to Workspace Quick Picker bindings
  document.getElementById("moveChatWsList")?.addEventListener("click", (ev) => {
    const item = ev.target.closest("[data-pick-move-ws]");
    if (!item || !state.moveChatWsModalChatId) return;
    void moveChatToWorkspace(state.moveChatWsModalChatId, item.getAttribute("data-pick-move-ws") || "");
  });
  document.getElementById("btnMoveChatCreateWs")?.addEventListener("click", () => {
    const cid = state.moveChatWsModalChatId;
    const chat = state.chats.find((c) => c.id === cid);
    const mod = (chat?.members || []).find((m) => m.role === "moderator") || chat?.members?.[0];
    const seedCwd = chat?.defaultCwd || mod?.effectiveCwd || "";
    closeModal("moveChatWorkspaceModal");
    openWorkspaceModal({
      initialFolders: seedCwd ? [seedCwd] : [],
      onCreated: async (ws) => {
        if (cid && ws?.id) {
          await moveChatToWorkspace(cid, ws.id);
        }
      },
    });
  });

  document.querySelectorAll("[data-toggle-cat]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const cat = btn.getAttribute("data-toggle-cat");
      state.collapsedCategories[cat] = !state.collapsedCategories[cat];
      renderSidebar();
    });
  });

  const openChannelPicker = async () => {
    openModal("openChannelSessionModal");
    const listEl = document.getElementById("channelModalList");
    if (listEl) listEl.innerHTML = '<div class="empty-state">正在拉取外部会话...</div>';
    try {
      const baseEp = resolveChannelEndpoint("sessions", "/api/channel/sessions");
      const sep = baseEp.includes("?") ? "&" : "?";
      const res = await api(`${baseEp}${sep}limit=80`);
      state.channelSessions = res.sessions || [];
    } catch {
      state.channelSessions = [];
    }
    renderChannelSessionModalList();
    setTimeout(() => document.getElementById("channelModalSearch")?.focus(), 40);
  };

  document.getElementById("btnBrandHome")?.addEventListener("click", () => openNewChatHome());
  document.getElementById("btnNewChatHome")?.addEventListener("click", () => openNewChatHome());
  document.getElementById("btnOpenInboxView")?.addEventListener("click", () => openInboxPage());
  document.getElementById("btnOpenAutomationsView")?.addEventListener("click", () => openAutomationsPage());
  document.getElementById("btnRefreshRewindList")?.addEventListener("click", () => {
    if (state.rewindModalChatId) void loadRewindCheckpoints(state.rewindModalChatId);
  });
  document.getElementById("btnQuickNewChat")?.addEventListener("click", () => openNewChatHome());
  document.getElementById("btnQuickOpenChannel")?.addEventListener("click", openChannelPicker);

  document.getElementById("channelModalSearch")?.addEventListener("input", renderChannelSessionModalList);
  document.getElementById("btnRefreshChannelModal")?.addEventListener("click", openChannelPicker);
  document.getElementById("btnOpenManualSessionId")?.addEventListener("click", () => {
    const val = (document.getElementById("channelModalSearch")?.value || "").trim();
    if (!val) {
      showToast("请输入目标会话 ID", true);
      return;
    }
    openAutoReplySessionStub(val, val);
    closeModal("openChannelSessionModal");
  });

  // Invite Role modal tabs & submit
  document.querySelectorAll("#inviteRoleTabs [data-invite-role]").forEach((btn) => {
    btn.addEventListener("click", () => syncInviteRoleModalFields(btn.getAttribute("data-invite-role")));
  });
  document.getElementById("inviteMrMode")?.addEventListener("change", () => {
    syncInviteRoleModalFields(state.inviteRoleModalRole || "mr_review");
  });
  document.getElementById("inviteRoleProvider")?.addEventListener("change", (ev) => {
    const sel = ev.currentTarget;
    const prev = sel?.dataset?.prevProvider || "agy";
    if (sel) sel.dataset.prevProvider = sel.value || "agy";
    syncInviteRoleModelSuggestions({ previousProvider: prev });
  });
  document.getElementById("inviteRoleModel")?.addEventListener("input", (ev) => {
    const el = ev.currentTarget;
    if (!el) return;
    const val = el.value.trim();
    const curProv = normalizeCliProviderId(document.getElementById("inviteRoleProvider")?.value || "agy");
    const isInCurCatalog = val && getModelCatalogForProvider(curProv).some((m) => m.id === val || m.baseId === val);
    el.dataset.manualInput = val && !isInCurCatalog ? "1" : "";
    const hintEl = document.getElementById("inviteRoleModelHint");
    if (hintEl) {
      hintEl.textContent = "";
      hintEl.classList.add("hidden");
    }
  });

  document.getElementById("btnSubmitInviteRole").addEventListener("click", async () => {
    const chatId = state.inviteRoleModalChatId;
    if (!chatId) return;
    const role = state.inviteRoleModalRole || "dev";
    const label = document.getElementById("inviteRoleLabel").value.trim();
    const payload = { role, label };

    if (role === "mr_review") {
      const reviewMode = document.getElementById("inviteMrMode")?.value || "peer_review";
      const mrUrl = document.getElementById("inviteMrUrl").value.trim();
      if (reviewMode === "author_gateway" && !mrUrl) {
        showToast("跟踪我的 MR 模式请先输入 MR 链接", true);
        return;
      }
      payload.reviewMode = reviewMode;
      payload.mrUrl = mrUrl;
      payload.note = document.getElementById("inviteMrNote").value.trim();
      if (reviewMode === "author_gateway") {
        payload.preferredReviewer = document.getElementById("inviteMrReviewer").value;
        payload.pairedDevMemberId = document.getElementById("inviteMrPairedDev").value;
        payload.autoMerge = document.getElementById("inviteMrAutoMerge").checked;
        payload.requestInitialReview = document.getElementById("inviteMrRequestInitial").checked;
      } else {
        payload.cwd = document.getElementById("inviteRoleCwd").value.trim();
        payload.provider = document.getElementById("inviteRoleProvider")?.value?.trim() || "agy";
        payload.model = document.getElementById("inviteRoleModel").value.trim();
        payload.initialMessage = document.getElementById("inviteRoleInitialMsg").value.trim();
      }
    } else {
      payload.specialty = document.getElementById("inviteRoleSpecialty")?.value.trim() || "";
      payload.ownedPaths = parseOwnedPathsInput(document.getElementById("inviteRoleOwnedPaths")?.value || "");
      payload.isolateWorktree = Boolean(document.getElementById("inviteRoleIsolateWorktree")?.checked);
      payload.cwd = document.getElementById("inviteRoleCwd").value.trim();
      payload.provider = document.getElementById("inviteRoleProvider")?.value?.trim() || "agy";
      payload.model = document.getElementById("inviteRoleModel").value.trim();
      payload.systemPrompt = document.getElementById("inviteRolePrompt").value.trim();
      payload.initialMessage = document.getElementById("inviteRoleInitialMsg").value.trim();
      if (payload.initialMessage) payload.currentTask = payload.initialMessage.slice(0, 140);
    }

    const btn = document.getElementById("btnSubmitInviteRole");
    btn.disabled = true;
    try {
      const res = await api(`/api/chats/${encodeURIComponent(chatId)}/members`, {
        method: "POST",
        body: JSON.stringify(payload),
      });
      closeModal("inviteRoleModal");
      if (res.chat) upsertChatInState(res.chat);
      showToast(res.existed ? "该 MR 已在当前协作群监听中" : `已拉入「${res.member?.label || role}」`);
    } catch (err) {
      showToast(`拉入角色失败: ${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  // Send result back to external channel session modal submit
  document.getElementById("btnSubmitSendChannel")?.addEventListener("click", async () => {
    const chatId = state.sendChannelModalChatId;
    const sessionId = (document.getElementById("sendChannelSessionId")?.value || "").trim();
    const text = (document.getElementById("sendChannelText")?.value || "").trim();
    if (!chatId || !sessionId || !text) {
      showToast("请填写目标会话 ID 和发送正文", true);
      return;
    }
    const btn = document.getElementById("btnSubmitSendChannel");
    if (btn) btn.disabled = true;
    const mentionSender = Boolean(document.getElementById("sendChannelMentionSender")?.checked);
    try {
      const res = await api(`/api/chats/${encodeURIComponent(chatId)}/send-external`, {
        method: "POST",
        body: JSON.stringify({
          sessionId,
          text,
          mentionSender,
          ...(mentionSender ? { refMsgId: "auto" } : {}),
        }),
      });
      closeModal("sendChannelModal");
      if (res.chat) upsertChatInState(res.chat);
      scheduleAutoReplyChatsReload();
      showToast(`已发送纯文本结果至 ${res.sessionTitle || sessionId}`);
    } catch (err) {
      showToast(`发送失败: ${err.message}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  // Confirm send delivery (direct interrupt vs queue) modal buttons
  const handleDeliveryChoice = async (interrupt) => {
    const pending = state.pendingSendDelivery;
    if (!pending) return;
    const clearQueue = interrupt ? Boolean(document.getElementById("sendDeliveryClearQueue")?.checked) : false;
    state.pendingSendDelivery = null;
    closeModal("sendDeliveryModal");
    await pending.onChoose({ interrupt, clearQueue });
  };
  document.getElementById("btnConfirmInterruptSend").addEventListener("click", () => void handleDeliveryChoice(true));
  document.getElementById("btnConfirmQueueSend").addEventListener("click", () => void handleDeliveryChoice(false));

  // Manual interrupt all active/queued members in modal
  document.getElementById("btnInterruptAllMembers").addEventListener("click", async () => {
    const chatId = state.manualInterruptModalChatId;
    const chat = state.chats.find((c) => c.id === chatId);
    if (!chat) return;
    const targets = (chat.members || []).filter(
      (m) => m.runtime?.busy || m.runtime?.inTurn || (m.runtime?.pendingCount || 0) > 0,
    );
    const btn = document.getElementById("btnInterruptAllMembers");
    btn.disabled = true;
    try {
      for (const m of targets) {
        await api(`/api/chats/${encodeURIComponent(chat.id)}/members/${encodeURIComponent(m.id)}/abort`, {
          method: "POST",
          body: JSON.stringify({ clearQueue: true, reason: "已人工全部打断并清空排队" }),
        });
      }
      closeModal("manualInterruptModal");
      showToast(`已全部打断 ${targets.length} 个角色并清空排队`);
    } catch (err) {
      showToast(`打断失败: ${err.message}`, true);
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById("btnFooterStatus")?.addEventListener("click", () => openSettingsModal("monitor"));
  document.getElementById("btnOpenSettings")?.addEventListener("click", () => openSettingsModal("config"));

  document.getElementById("btnTogglePause").addEventListener("click", async () => {
    const paused = state.status?.paused;
    try {
      const res = await api(paused ? "/api/bridge/resume" : "/api/bridge/pause", { method: "POST" });
      state.status = res.status;
      renderStatus();
      showToast(paused ? "已恢复自动回复" : "已暂停自动回复");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.querySelectorAll("[data-close-modal]").forEach((btn) => {
    btn.addEventListener("click", () => closeModal(btn.getAttribute("data-close-modal")));
  });
  document.querySelectorAll(".modal-backdrop").forEach((backdrop) => {
    backdrop.addEventListener("click", (ev) => {
      if (ev.target === backdrop) closeModal(backdrop.id);
    });
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape") {
      if (state.mobileDrawerOpen) {
        closeMobileDrawer();
      }
      const lb = document.getElementById("t3ImageLightbox");
      if (lb && !lb.classList.contains("hidden")) {
        lb.classList.add("hidden");
        window.AgentWorkbench?.syncNativeBrowserBounds?.({ force: true });
        return;
      }
      if (state.openQueuePopover) {
        closeQueuePopover();
      }
      document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach((m) => closeModal(m.id));
      document.querySelectorAll("[data-t3-popover]:not(.hidden)").forEach((p) => {
        p.classList.add("hidden");
        p.classList.remove("is-model-popover", "is-ws-picker-popover", "is-flip-up", "is-flip-down");
        p.innerHTML = "";
      });
      document.querySelectorAll("[data-t3-ws-cwd-btn].is-open").forEach((btn) => {
        btn.classList.remove("is-open");
        btn.setAttribute("aria-expanded", "false");
      });
      window.AgentWorkbench?.syncNativeBrowserBounds?.({ force: true });
    }
    if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "k") {
      ev.preventDefault();
      if (window.WorkbenchGlobalSearch?.isOpen?.()) {
        window.WorkbenchGlobalSearch.close();
      } else {
        window.WorkbenchSidebarContextMenu?.close?.({ restoreFocus: false });
        window.WorkbenchChatRefPicker?.close?.();
        if (state.openQueuePopover) closeQueuePopover();
        document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach((m) => closeModal(m.id));
        window.WorkbenchGlobalSearch?.open?.();
      }
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && !ev.altKey && ev.key === "\\") {
      ev.preventDefault();
      toggleDesktopSidebar();
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && !ev.shiftKey && !ev.altKey && ev.key.toLowerCase() === "n") {
      ev.preventDefault();
      window.WorkbenchSidebarContextMenu?.close?.({ restoreFocus: false });
      window.WorkbenchChatRefPicker?.close?.();
      if (state.openQueuePopover) {
        closeQueuePopover();
      }
      document.querySelectorAll(".modal-backdrop:not(.hidden)").forEach((m) => closeModal(m.id));
      openNewChatHome();
      return;
    }
    if ((ev.metaKey || ev.ctrlKey) && ev.shiftKey && ev.key.toLowerCase() === "m") {
      const activePane = document.activeElement?.closest(".chat-pane") || document.querySelector("#primaryPane .chat-pane");
      const modelBtn = activePane?.querySelector("[data-t3-model-btn]");
      if (modelBtn) {
        ev.preventDefault();
        modelBtn.click();
      }
    }
  });

  document.querySelectorAll("#settingsTabs .settings-nav-item").forEach((btn) => {
    btn.addEventListener("click", () => switchSettingsTab(btn.getAttribute("data-settings-tab")));
  });

  document.getElementById("btnRestart").addEventListener("click", async () => {
    try {
      showToast("正在重启桥接...");
      const res = await api("/api/bridge/restart", { method: "POST" });
      state.status = res.status;
      renderStatus();
      showToast("桥接已重启");
    } catch (err) {
      showToast(`重启失败: ${err.message}`, true);
    }
  });

  document.getElementById("btnStartStop").addEventListener("click", async () => {
    const running = state.status?.running;
    try {
      const res = await api(running ? "/api/bridge/stop" : "/api/bridge/start", { method: "POST" });
      state.status = res.status;
      renderStatus();
      showToast(running ? "已停止监听" : "已启动监听");
    } catch (err) {
      showToast(err.message, true);
    }
  });

  document.getElementById("btnChannelHostRestart")?.addEventListener("click", async () => {
    if (!confirm("确定重启并重新托管当前通道宿主服务吗？")) return;
    const btn = document.getElementById("btnChannelHostRestart");
    const prevText = btn?.textContent || "重启通道宿主";
    if (btn) {
      btn.disabled = true;
      btn.textContent = "重启中...";
    }
    try {
      showToast("正在重启通道宿主...");
      const ep = resolveChannelEndpoint("hostRestart", "/api/channel/host-restart");
      const res = await api(ep, { method: "POST" });
      if (res?.status && typeof res.status === "object") {
        state.status = res.status;
        renderStatus();
      }
      if (res?.status?.running && !res?.status?.connected) {
        showToast("通道宿主已重启，正在重连通道...");
      } else {
        showToast("通道宿主已重新托管");
      }
    } catch (err) {
      if (err?.data?.status && typeof err.data.status === "object") {
        state.status = err.data.status;
        renderStatus();
      }
      showToast(`重新托管失败: ${err.message}`, true);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = prevText;
      }
    }
  });

  document.getElementById("btnClearLogs").addEventListener("click", () => {
    state.logs = [];
    document.getElementById("logConsole").innerHTML = "";
  });

  document.getElementById("btnClearAudit").addEventListener("click", async () => {
    if (!confirm("确定清空所有消息审计记录吗？")) return;
    await api("/api/audit", { method: "DELETE" });
    state.audit = [];
    state.autoReplyHistoryCache.clear();
    state.selectedAuditId = null;
    renderAudit();
    await loadAutoReplyChats();
    showToast("已清空审计记录");
  });

  document.querySelectorAll("#auditFilterPills .pill").forEach((pill) => {
    pill.addEventListener("click", () => {
      document.querySelectorAll("#auditFilterPills .pill").forEach((p) => p.classList.remove("active"));
      pill.classList.add("active");
      state.auditFilter = pill.getAttribute("data-filter");
      renderAudit();
    });
  });

  document.getElementById("auditSearch").addEventListener("input", (ev) => {
    state.auditSearch = ev.target.value;
    renderAudit();
  });

  document.getElementById("btnDetectCliProviders")?.addEventListener("click", () => {
    void detectCliProviders({ silent: false });
  });

  document.getElementById("btnReloadConfig").addEventListener("click", async () => {
    await loadConfig();
    showToast("已重新读取配置");
  });

  document.getElementById("btnToggleRawJson").addEventListener("click", () => {
    try {
      if (!state.rawJsonMode) {
        const cur = readConfigFromForm();
        document.getElementById("cfgRawJson").value = JSON.stringify(cur, null, 2);
      } else {
        const parsed = JSON.parse(document.getElementById("cfgRawJson").value);
        state.config = parsed;
        fillConfigForm(parsed);
      }
      state.rawJsonMode = !state.rawJsonMode;
      document.getElementById("configFormWrap").classList.toggle("hidden", state.rawJsonMode);
      document.getElementById("configRawWrap").classList.toggle("hidden", !state.rawJsonMode);
      document.getElementById("btnToggleRawJson").textContent = state.rawJsonMode ? "可视化表单" : "原始 JSON";
    } catch (err) {
      showToast(`JSON 语法错误: ${err.message}`, true);
    }
  });

  document.getElementById("btnSaveConfig").addEventListener("click", async () => {
    try {
      const nextCfg = readConfigFromForm();
      const res = await api("/api/config", {
        method: "PUT",
        body: JSON.stringify({ config: nextCfg }),
      });
      state.config = res.config;
      state.status = res.status;
      fillConfigForm(state.config);
      populateReviewerSelect();
      renderStatus();
      renderWorkspace();
      showToast("配置已保存并热生效");
    } catch (err) {
      showToast(`保存失败: ${err.message}`, true);
    }
  });

  document.getElementById("btnLoadChannelSessions")?.addEventListener("click", async () => {
    const picker = document.getElementById("channelSessionPicker");
    if (!picker) return;
    picker.classList.remove("hidden");
    picker.innerHTML = '<div class="muted">正在拉取外部会话...</div>';
    try {
      const baseEp = resolveChannelEndpoint("sessions", "/api/channel/sessions");
      const sep = baseEp.includes("?") ? "&" : "?";
      const res = await api(`${baseEp}${sep}limit=80`);
      state.channelSessions = res.sessions || [];
      const selectedSet = new Set(linesToArray(document.getElementById("cfgAllowedSessions").value));
      if (!state.channelSessions.length) {
        picker.innerHTML = '<div class="muted">未获取到外部会话（请确认已启用通道插件）</div>';
        return;
      }
      picker.innerHTML = state.channelSessions
        .map(
          (s) => `
        <label class="session-pick-item">
          <input type="checkbox" value="${esc(s.id)}" ${selectedSet.has(s.id) ? "checked" : ""} />
          <span class="tag">${s.type === "group" ? "群" : "私"}</span>
          <span>${esc(s.title)}</span>
          <span class="mono muted">${esc(s.id)}</span>
        </label>`,
        )
        .join("");
      picker.querySelectorAll("input[type=checkbox]").forEach((cb) => {
        cb.addEventListener("change", () => {
          const cur = new Set(linesToArray(document.getElementById("cfgAllowedSessions").value));
          if (cb.checked) cur.add(cb.value);
          else cur.delete(cb.value);
          document.getElementById("cfgAllowedSessions").value = [...cur].join("\n");
        });
      });
    } catch (err) {
      picker.innerHTML = `<div style="color:var(--red-fg)">加载失败: ${esc(err.message)}</div>`;
    }
  });

  // Remote Access & Mobile settings bindings
  document.getElementById("btnRefreshRemoteInfo")?.addEventListener("click", async () => {
    await Promise.all([loadAuthStatus(), loadRemoteInfo()]);
    showToast("已刷新远程访问状态");
  });

  document.getElementById("btnSaveRemoteSettings")?.addEventListener("click", async () => {
    const enabled = Boolean(document.getElementById("cfgRemoteEnabled")?.checked);
    const allowLoopbackBypass = Boolean(document.getElementById("cfgRemoteAllowLoopback")?.checked);
    const host = (document.getElementById("cfgRemoteHost")?.value || "").trim() || state.remoteInfo?.host || "127.0.0.1";
    const sessionTtlDays = Math.max(
      1,
      Math.min(90, Number(document.getElementById("cfgRemoteSessionTtl")?.value || 7) || 7),
    );
    const publicBaseUrlRaw = (document.getElementById("cfgRemotePublicBaseUrl")?.value || "").trim().replace(/\/+$/, "");
    if (publicBaseUrlRaw && !/^https?:\/\/[^/\s]+/i.test(publicBaseUrlRaw)) {
      showToast("公网/内网入口 URL 格式无效，请以 http:// 或 https:// 开头", true);
      document.getElementById("cfgRemotePublicBaseUrl")?.focus();
      return;
    }
    const tunnelPortRaw = (document.getElementById("cfgRemoteTunnelPort")?.value ?? "").trim();
    const tunnelPort = tunnelPortRaw === "" ? 0 : Number(tunnelPortRaw);
    if (!Number.isInteger(tunnelPort) || (tunnelPort !== 0 && (tunnelPort < 1024 || tunnelPort > 65535))) {
      showToast("本机强制鉴权隧道端口需为 0（关闭）或 1024~65535 之间的整数", true);
      document.getElementById("cfgRemoteTunnelPort")?.focus();
      return;
    }

    const pwdInput = document.getElementById("remotePasswordInput");
    const pendingPwd = pwdInput ? pwdInput.value : "";

    if (enabled && !state.remoteInfo?.hasPassword && pendingPwd.length < 6) {
      showToast("首次开启远程访问前，请先在下方输入至少 6 位访问密码", true);
      pwdInput?.focus();
      return;
    }

    const btn = document.getElementById("btnSaveRemoteSettings");
    if (btn) btn.disabled = true;
    try {
      const payload = {
        enabled,
        host,
        allowLoopbackBypass,
        sessionTtlDays,
        tunnelPort,
        publicBaseUrl: publicBaseUrlRaw,
      };
      if (pendingPwd.length >= 6) payload.password = pendingPwd;
      const res = await api("/api/remote/settings", {
        method: "PUT",
        body: JSON.stringify(payload),
      });
      const info = res?.info || res;
      state.remoteInfo = info;
      syncRemoteConfigInState(info);
      const nextPublicUrl = String(info.publicBaseUrl || "").trim().replace(/\/+$/, "");
      if (nextPublicUrl) {
        state.selectedPairBaseUrl = nextPublicUrl;
      }
      if (pendingPwd.length >= 6 && pwdInput) pwdInput.value = "";
      renderRemoteSettingsPanel();
      showToast(info.needsRestart ? "远程访问设置已保存（需重启客户端/管理服务应用新监听地址）" : "远程访问设置已保存并已实时生效");
    } catch (err) {
      if (!err?.isAuthError) showToast(`保存失败: ${err.message}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  document.getElementById("btnSaveRemotePassword")?.addEventListener("click", async () => {
    const pwdInput = document.getElementById("remotePasswordInput");
    const password = pwdInput ? pwdInput.value : "";
    if (password.length < 6) {
      showToast("访问密码长度至少为 6 位", true);
      pwdInput?.focus();
      return;
    }
    const btn = document.getElementById("btnSaveRemotePassword");
    if (btn) btn.disabled = true;
    try {
      await api("/api/remote/password", {
        method: "POST",
        body: JSON.stringify({ password }),
      });
      if (pwdInput) pwdInput.value = "";
      await loadRemoteInfo({ silent: true });
      showToast("远程访问密码已更新");
    } catch (err) {
      if (!err?.isAuthError) showToast(`更新密码失败: ${err.message}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  const generatePairCode = async () => {
    const btn = document.getElementById("btnGenerateRemotePair");
    if (btn) btn.disabled = true;
    try {
      const body = state.selectedPairBaseUrl ? { baseUrl: state.selectedPairBaseUrl } : {};
      const res = await api("/api/remote/pair", {
        method: "POST",
        body: JSON.stringify(body),
      });
      renderRemotePairResult(res);
      showToast("已生成一次性手机扫码登录码（3 分钟有效）");
    } catch (err) {
      if (!err?.isAuthError) showToast(`生成扫码登录码失败: ${err.message}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  };
  document.getElementById("btnGenerateRemotePair")?.addEventListener("click", () => void generatePairCode());
  document.getElementById("btnRegeneratePair")?.addEventListener("click", () => void generatePairCode());

  document.getElementById("btnCopyPairUrl")?.addEventListener("click", async () => {
    const url = state.remotePair?.pairUrl || "";
    if (!url) return;
    const ok = await copyTextWithFallback(url);
    showToast(ok ? "已复制一次性配对链接" : "复制失败，请手动复制", !ok);
  });

  document.getElementById("btnRevokeAllSessions")?.addEventListener("click", async () => {
    if (!confirm("确定强制下线所有远程登录设备吗？（包括当前远程会话）")) return;
    const btn = document.getElementById("btnRevokeAllSessions");
    if (btn) btn.disabled = true;
    try {
      const res = await api("/api/remote/sessions", { method: "DELETE" });
      if (state.authStatus && !state.authStatus.isLoopback) {
        redirectToLogin();
        return;
      }
      showToast(`已下线 ${res.revokedCount ?? 0} 个远程会话`);
      await loadRemoteInfo({ silent: true });
    } catch (err) {
      if (!err?.isAuthError) showToast(`操作失败: ${err.message}`, true);
    } finally {
      if (btn) btn.disabled = false;
    }
  });

  const onLogoutClick = async () => {
    if (!confirm("确定退出当前远程登录并返回登录页吗？")) return;
    await performRemoteLogout();
  };
  document.getElementById("btnRemoteLogout")?.addEventListener("click", () => void onLogoutClick());
  document.getElementById("btnFooterLogout")?.addEventListener("click", () => void onLogoutClick());
}

setInterval(() => {
  if (typeof document !== "undefined" && document.hidden) return;
  const hasAnyBusy = state.chats.some((c) => Boolean(c?.busy));
  if (!hasAnyBusy && !state.openQueuePopover) return;
  if (hasAnyBusy) {
    document.querySelectorAll("[data-elapsed-chat][data-elapsed-member]").forEach((el) => {
      const cid = el.getAttribute("data-elapsed-chat");
      const mid = el.getAttribute("data-elapsed-member");
      const chat = state.chats.find((c) => c.id === cid);
      const member = chat?.members?.find((m) => m.id === mid);
      const startedAt = member?.runtime?.busy ? member.runtime.startedAt : 0;
      if (startedAt) {
        const nextText = fmtDuration(Math.max(0, Date.now() - startedAt));
        if (el.textContent !== nextText) el.textContent = nextText;
      }
    });
  }
  if (state.openQueuePopover) {
    document.querySelectorAll("[data-queue-popover]:not(.hidden) [data-queue-time]").forEach((el) => {
      const ts = Number(el.getAttribute("data-queue-time") || 0);
      if (ts > 0) {
        const nextText = fmtShortAgo(ts);
        if (el.textContent !== nextText) el.textContent = nextText;
      }
    });
  }
}, 1000);

// ==================== Workbench Bridge Helpers ====================

function refreshChatComposerAttachments(chatId, { focus = false } = {}) {
  const ctrl = state.chatComposerCtrls.get(chatId);
  if (!ctrl) return;
  ctrl.t3Ctrl?.refreshAttachments?.();
  ctrl.refreshRoutePreview?.();
  if (focus && ctrl.input && ctrl.input.isConnected) {
    ctrl.input.focus();
  }
}

function insertTextIntoChatComposer(chatId, text) {
  const snippet = String(text || "");
  if (!snippet) return;
  const ctrl = state.chatComposerCtrls.get(chatId);
  const draftKey = `chat:${chatId}`;
  if (ctrl?.input && ctrl.input.isConnected) {
    const cur = ctrl.input.value || "";
    const sep = cur && !cur.endsWith("\n") ? "\n\n" : "";
    ctrl.input.value = `${cur}${sep}${snippet}`;
    state.drafts.set(draftKey, ctrl.input.value);
    autoResizeTextarea(ctrl.input);
    ctrl.refreshRoutePreview?.();
    ctrl.t3Ctrl?.syncSendState?.();
    ctrl.input.focus();
    try {
      ctrl.input.setSelectionRange(ctrl.input.value.length, ctrl.input.value.length);
    } catch {}
  } else {
    const cur = state.drafts.get(draftKey) || "";
    const sep = cur && !cur.endsWith("\n") ? "\n\n" : "";
    state.drafts.set(draftKey, `${cur}${sep}${snippet}`);
  }
}

function bindWorkbenchChatLinks(rootEl, chatId) {
  if (!rootEl || !chatId || !window.AgentWorkbench) return;
  rootEl.querySelectorAll("[data-wb-open-file]").forEach((el) => {
    if (el.dataset.boundWbLink) return;
    el.dataset.boundWbLink = "1";
    el.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const rawPath = el.getAttribute("data-wb-open-file") || "";
      if (rawPath) window.AgentWorkbench.openFile(chatId, rawPath);
    });
  });

  rootEl.querySelectorAll("[data-wb-open-url]").forEach((el) => {
    if (el.dataset.boundWbLink) return;
    el.dataset.boundWbLink = "1";
    el.addEventListener("click", (ev) => {
      if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.button !== 0) return;
      const url = el.getAttribute("data-wb-open-url") || el.getAttribute("href") || "";
      if (!url) return;
      ev.preventDefault();
      ev.stopPropagation();
      window.AgentWorkbench.openUrl(chatId, url);
    });
  });

  rootEl.querySelectorAll(".diff-stat").forEach((el) => {
    if (el.dataset.boundWbLink) return;
    el.dataset.boundWbLink = "1";
    el.classList.add("is-clickable");
    el.title = "点击在右侧工作台打开 Review (Code Diff)";
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      window.AgentWorkbench.openReview(chatId);
    });
  });
}

function bindCollabMemberDrawer(rootEl, chat, { onMention = null } = {}) {
  if (!rootEl || !chat) return;
  const members = chat.members || [];
  const memberById = new Map(members.map((m) => [m.id, m]));

  rootEl.querySelectorAll("[data-open-invite-role]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", () => openInviteRoleModal(chat.id));
  });

  rootEl.querySelectorAll("[data-open-mr-browser]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", () => {
      const url = btn.getAttribute("data-open-mr-browser") || "";
      if (!url) return;
      if (window.AgentWorkbench?.openUrl) {
        window.AgentWorkbench.openUrl(chat.id, url);
      } else {
        window.open(url, "_blank", "noopener");
      }
    });
  });

  rootEl.querySelectorAll("[data-prepare-peer-wt]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", async () => {
      const mid = btn.getAttribute("data-prepare-peer-wt") || "";
      if (!mid) return;
      const origText = btn.textContent;
      btn.disabled = true;
      btn.textContent = "准备中...";
      try {
        const res = await api(`/api/chats/${encodeURIComponent(chat.id)}/worktree/prepare-mr`, {
          method: "POST",
          body: JSON.stringify({ memberId: mid, waitForDeps: true }),
        });
        if (res.chat) upsertChatInState(res.chat);
        showToast(
          `隔离 Worktree 已就绪: ${res.sourceBranch || ""}${res.headSha ? ` @ ${res.headSha}` : ""}`,
        );
      } catch (err) {
        showToast(`准备 Worktree 失败: ${err.message}`, true);
        btn.disabled = false;
        btn.textContent = origText;
      }
    });
  });

  rootEl.querySelectorAll("[data-view-role-messages]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", () => {
      const mid = btn.getAttribute("data-view-role-messages") || "";
      if (window.AgentWorkbench?.openRoleMessages) {
        window.AgentWorkbench.openRoleMessages(chat.id, mid);
      }
    });
  });

  rootEl.querySelectorAll("[data-mention-label]").forEach((el) => {
    if (el.dataset.boundMem) return;
    el.dataset.boundMem = "1";
    el.addEventListener("click", () => {
      const mid = el.getAttribute("data-mention-id") || "";
      const label = el.getAttribute("data-mention-label") || "";
      if (onMention) {
        onMention(mid, label);
      } else {
        state.chatComposerCtrls.get(chat.id)?.insertMentionById?.(mid, label);
      }
    });
  });

  rootEl.querySelectorAll("[data-edit-member]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", () => {
      const mid = btn.getAttribute("data-edit-member");
      const cur = state.chatEditingMember.get(chat.id) || "";
      state.chatEditingMember.set(chat.id, cur === mid ? "" : mid);
      window.AgentWorkbench?.onChatUpdated?.(state.chats.find((c) => c.id === chat.id) || chat);
    });
  });

  rootEl.querySelectorAll("[data-cancel-member-edit]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", () => {
      state.chatEditingMember.delete(chat.id);
      window.AgentWorkbench?.onChatUpdated?.(state.chats.find((c) => c.id === chat.id) || chat);
    });
  });

  rootEl.querySelectorAll("[data-focus-member]").forEach((el) => {
    if (el.dataset.boundMem) return;
    el.dataset.boundMem = "1";
    el.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const mid = el.getAttribute("data-focus-member") || "";
      if (mid) focusMemberInChat(chat.id, mid);
    });
  });

  rootEl.querySelectorAll("[data-toggle-chat-scaling]").forEach((cb) => {
    if (cb.dataset.boundMem) return;
    cb.dataset.boundMem = "1";
    cb.addEventListener("change", async () => {
      const enabled = Boolean(cb.checked);
      cb.disabled = true;
      try {
        const res = await api(`/api/chats/${encodeURIComponent(chat.id)}`, {
          method: "PATCH",
          body: JSON.stringify({ scaling: { enabled } }),
        });
        if (res.chat) upsertChatInState(res.chat);
        showToast(enabled ? "已开启本群主管理动态分工" : "已关闭本群主管理动态分工（仅复用已有角色）");
      } catch (err) {
        cb.checked = !enabled;
        showToast(`更新动态分工设置失败: ${err.message}`, true);
      } finally {
        cb.disabled = false;
      }
    });
  });

  rootEl.querySelectorAll("[data-cleanup-idle-members]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      try {
        await cleanupIdleDynamicMembers(chat.id);
      } catch (err) {
        showToast(`清理空闲动态角色失败: ${err.message}`, true);
      } finally {
        btn.disabled = false;
      }
    });
  });

  rootEl.querySelectorAll("[data-member-edit-form]").forEach((form) => {
    if (form.dataset.boundMem) return;
    form.dataset.boundMem = "1";
    const provSel = form.querySelector('select[name="provider"]');
    const modelInput = form.querySelector('input[name="model"]');
    const datalistEl = form.querySelector("[data-member-edit-datalist]");
    const hintEl = form.querySelector("[data-member-edit-model-hint]");
    if (provSel && !provSel.dataset.prevProvider) {
      provSel.dataset.prevProvider = normalizeCliProviderId(provSel.value || "agy");
    }
    modelInput?.addEventListener("input", () => {
      const val = modelInput.value.trim();
      const curProv = normalizeCliProviderId(provSel?.value || "agy");
      const isInCurCatalog = val && getModelCatalogForProvider(curProv).some((m) => m.id === val || m.baseId === val);
      modelInput.dataset.manualInput = val && !isInCurCatalog ? "1" : "";
      if (hintEl) {
        hintEl.textContent = "";
        hintEl.classList.add("hidden");
      }
    });
    provSel?.addEventListener("change", () => {
      if (!modelInput) return;
      const prevProv = normalizeCliProviderId(provSel.dataset.prevProvider || "agy");
      const nextProv = normalizeCliProviderId(provSel.value || "agy");
      provSel.dataset.prevProvider = nextProv;
      const nextCatalog = getModelCatalogForProvider(nextProv);
      const defModel = getProviderDefaultModel(nextProv);
      modelInput.placeholder = defModel || "";
      if (datalistEl) {
        const seenIds = new Set();
        const opts = [];
        for (const item of nextCatalog) {
          if (!item?.id || seenIds.has(item.id)) continue;
          seenIds.add(item.id);
          const lbl = [item.label && item.label !== item.id ? item.label : "", item.isDefault ? "默认" : ""].filter(Boolean).join(" · ");
          opts.push(`<option value="${esc(item.id)}"${lbl ? ` label="${esc(lbl)}"` : ""}></option>`);
        }
        datalistEl.innerHTML = opts.join("");
      }
      const curVal = modelInput.value.trim();
      if (curVal && prevProv !== nextProv) {
        const belongsToNext = nextCatalog.some((x) => x.id === curVal || x.baseId === curVal);
        const belongsToPrev = getModelCatalogForProvider(prevProv).some((x) => x.id === curVal || x.baseId === curVal);
        const belongsToAnyOther = getUnifiedModelCatalog().some(
          (x) => x.cliProvider !== nextProv && (x.id === curVal || x.baseId === curVal),
        );
        const isManual = modelInput.dataset.manualInput === "1";
        if (!belongsToNext && (!isManual || belongsToPrev || belongsToAnyOther)) {
          modelInput.value = "";
          delete modelInput.dataset.manualInput;
          if (hintEl) {
            hintEl.textContent = `已切换至 ${getCliProviderDisplayName(nextProv)}，原 ${getCliProviderShortName(prevProv)} 模型「${curVal}」已清空（留空将使用 ${defModel || "默认模型"}）`;
            hintEl.classList.remove("hidden");
          }
        } else if (!belongsToNext && hintEl) {
          hintEl.textContent = `当前引擎为 ${getCliProviderDisplayName(nextProv)}，请确认自定义模型「${curVal}」受该引擎支持`;
          hintEl.classList.remove("hidden");
        } else if (hintEl) {
          hintEl.textContent = "";
          hintEl.classList.add("hidden");
        }
      } else if (hintEl) {
        hintEl.textContent = "";
        hintEl.classList.add("hidden");
      }
    });
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const mid = form.getAttribute("data-member-edit-form");
      const fd = new FormData(form);
      const patch = {
        model: String(fd.get("model") || "").trim(),
        effort: String(fd.get("effort") || "").trim(),
        mode: String(fd.get("mode") || "auto").trim(),
        cwd: String(fd.get("cwd") || "").trim(),
      };
      if (fd.has("provider")) patch.provider = normalizeCliProviderId(fd.get("provider"));
      if (fd.has("specialty")) patch.specialty = String(fd.get("specialty") || "").trim();
      if (fd.has("ownedPaths")) patch.ownedPaths = parseOwnedPathsInput(fd.get("ownedPaths"));
      if (fd.has("currentTask")) patch.currentTask = String(fd.get("currentTask") || "").trim();
      if (fd.has("systemPrompt")) patch.systemPrompt = String(fd.get("systemPrompt") || "").trim();
      try {
        const res = await api(`/api/chats/${encodeURIComponent(chat.id)}/members/${encodeURIComponent(mid)}`, {
          method: "PATCH",
          body: JSON.stringify(patch),
        });
        state.chatEditingMember.delete(chat.id);
        if (res.chat) upsertChatInState(res.chat);
        showToast("已更新角色设置");
      } catch (err) {
        showToast(`更新失败: ${err.message}`, true);
      }
    });
  });

  bindMemberInterruptButtons(rootEl, chat);

  rootEl.querySelectorAll("[data-toggle-drawer-steps]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      const key = btn.getAttribute("data-toggle-drawer-steps");
      if (!key) return;
      const willOpen = !state.drawerStepsExpanded.has(key);
      if (willOpen) state.drawerStepsExpanded.add(key);
      else state.drawerStepsExpanded.delete(key);
      btn.setAttribute("aria-expanded", willOpen ? "true" : "false");
      btn.querySelector(".gc-live-prog-chev")?.classList.toggle("is-open", willOpen);
      const panel = btn.parentElement?.querySelector("[data-drawer-steps-panel]");
      panel?.classList.toggle("hidden", !willOpen);
    });
  });

  rootEl.querySelectorAll("[data-reset-member]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", async () => {
      const mid = btn.getAttribute("data-reset-member");
      try {
        const res = await api(`/api/chats/${encodeURIComponent(chat.id)}/members/${encodeURIComponent(mid)}/reset`, {
          method: "POST",
          body: "{}",
        });
        if (res.chat) upsertChatInState(res.chat);
        showToast("已重置该角色上下文");
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  rootEl.querySelectorAll("[data-remove-member]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", async () => {
      const mid = btn.getAttribute("data-remove-member");
      const m = memberById.get(mid);
      if (!confirm(`确定将「${m?.label || "该角色"}」移出协作群吗？`)) return;
      try {
        const res = await api(`/api/chats/${encodeURIComponent(chat.id)}/members/${encodeURIComponent(mid)}`, {
          method: "DELETE",
        });
        if (res.chat) upsertChatInState(res.chat);
        showToast("已移出角色");
      } catch (err) {
        showToast(err.message, true);
      }
    });
  });

  rootEl.querySelectorAll("[data-mr-act]").forEach((btn) => {
    if (btn.dataset.boundMem) return;
    btn.dataset.boundMem = "1";
    btn.addEventListener("click", async () => {
      const act = btn.getAttribute("data-mr-act");
      const mid = btn.getAttribute("data-mr-mid");
      if (act === "merge" && !confirm("确定立即合并该 MR 吗？")) return;
      try {
        const res = await api(`/api/chats/${encodeURIComponent(chat.id)}/members/${encodeURIComponent(mid)}/mr/${encodeURIComponent(act)}`, {
          method: "POST",
          body: "{}",
        });
        if (res.chat) upsertChatInState(res.chat);
        showToast(res.summary || "已执行 MR 操作");
      } catch (err) {
        showToast(`操作失败: ${err.message}`, true);
      }
    });
  });
}

if (window.AgentWorkbench) {
  window.AgentWorkbench.init({
    state,
    api,
    esc,
    showToast,
    fmtTime,
    fmtDateTime,
    fmtAgo,
    fmtShortAgo,
    fmtDuration,
    fmtBytes,
    shortDirLabel,
    renderSafeMarkdown,
    renderDiffStatHtml,
    renderCollabMemberDrawerHtml,
    bindCollabMemberDrawer,
    renderCollabTimelineItemsHtml,
    renderLiveMemberBubbleHtml,
    renderRoleAvatar,
    shouldShowInMainTimeline,
    shouldShowInRoleDrawerTimeline,
    getRoleDrawerTimelineItems,
    getChatSubRoleMembers,
    getOwnerMessageTargets,
    classifySystemEventForSubRoles,
    sortMembersForDisplay,
    getSortedBusyMembers,
    hydrateCollabTimelineNode,
    bindWorkLogInteractions,
    bindMemberInterruptButtons,
    bindLiveProgressInteractions,
    bindQueuePopoverTriggers,
    bindWorkbenchChatLinks,
    bindImagePreviewClicks,
    bindChatRefClicks,
    hydrateCollapsibleProse,
    hydrateSystemPills,
    hydrateMermaidInContainer,
    setProseWrapExpanded,
    setSysGroupExpanded,
    computeLiveWorkLogSig,
    computePendingJobsSig,
    normalizeLiveActivityText,
    collectChatMentionsFromInput,
    openSendDeliveryModal,
    syncAllTopbarMembersPillsForChat,
    clearRoleUnread,
    getUnreadSubRoleIds,
    buildTopbarMembersPillState,
    retryCollabFailedMessage,
    forkCollabChatAtMessage,
    openRewindModal,
    openSendChannelModal,
    getLinkedSession,
    getMemberTooltip,
    getTargetComposerSettings: (member) => {
      const prov = normalizeCliProviderId(member?.provider || "agy");
      const mdl =
        member?.effectiveModel ||
        member?.model ||
        (prov === "agy" ? state.config?.agent?.model || getProviderDefaultModel("agy") : getProviderDefaultModel(prov));
      const md = MODE_META[member?.mode] ? member.mode : "auto";
      return { provider: prov, model: mdl, mode: md };
    },
    normalizeMemberProgress,
    normalizeMemberVerification,
    computeMemberProgressSig,
    getProgressToneClass,
    formatMemberStepHeadline,
    formatCompactRemainingHint,
    formatVerificationTooltip,
    getMemberInstanceBadge,
    renderSpecialtyPillHtml,
    getChatTeamStats,
    getIdleDynamicMembers,
    focusMemberInChat,
    cleanupIdleDynamicMembers,
    openImageLightbox,
    openInviteRoleModal,
    upsertChatInState,
    renderWorkspace,
    renderSidebar,
    getDraftAttachments,
    setDraftAttachments,
    refreshChatComposerAttachments,
    insertTextIntoChatComposer,
    closeSplitViewForWorkbench: () => {
      if (state.splitView) {
        state.splitView = false;
        renderSidebar();
        renderWorkspace({ force: true });
      }
    },
  });
}

if (window.WorkbenchGlobalSearch) {
  window.WorkbenchGlobalSearch.init({
    api,
    openModal,
    closeModal,
    fmtShortAgo,
    onSelectResult: (match) => {
      void navigateToSearchMatch(match);
    },
  });
}

if (window.WorkbenchMemoryPanel) {
  window.WorkbenchMemoryPanel.init({
    api,
    showToast,
    openSettingsModal,
    openModal,
    closeModal,
    fmtShortAgo,
    onOpenChat: (chatId) => {
      void navigateToSearchMatch({ kind: "chat", id: chatId });
    },
  });
  document.getElementById("btnOpenMemoryCenterFromInjected")?.addEventListener("click", () => {
    closeModal("injectedMemoriesModal");
    openSettingsModal("memory");
  });
}

if (window.WorkbenchInboxPanel) {
  window.WorkbenchInboxPanel.init({
    api,
    showToast,
    fmtShortAgo,
    onOpenChat: (chatId) => {
      void navigateToReferencedChat(chatId);
    },
    onCountChange: (count, snap) => {
      const badgeCount = resolveInboxBadgeCount(snap) ?? count;
      syncSidebarInboxBadge(badgeCount);
      if (snap?.items) notifyNativeDesktopForInboxItems(snap.items);
    },
  });
}

if (window.WorkbenchAutomationsPanel) {
  window.WorkbenchAutomationsPanel.init({
    api,
    showToast,
    fmtShortAgo,
    onOpenChat: (chatId) => {
      void navigateToReferencedChat(chatId);
    },
    onActiveCountChange: (count) => {
      syncSidebarAutomationsPill(count);
    },
    getWorkspaces: () => state.workspaces || [],
    getModels: () => state.models || [],
    getChannelSessions: () => state.channelSessions || [],
  });
}

if (window.WorkbenchExtensionsPanel) {
  window.WorkbenchExtensionsPanel.init({
    api,
    showToast,
    getCurrentCwd: () => {
      if (state.activeView?.kind === "chat") {
        const c = state.chats.find((x) => x.id === state.activeView.id);
        if (c?.defaultCwd) return c.defaultCwd;
      }
      return state.newChat?.cwd || "";
    },
    onInsertTemplate: (tpl) => {
      const promptText = String(tpl?.prompt || "").trim();
      if (!promptText) return;
      closeModal("settingsModal");
      if (state.activeView?.kind === "chat") {
        insertTextIntoChatComposer(state.activeView.id, promptText);
      } else {
        const input = document.querySelector("#primaryPane [data-composer-input]");
        if (input) {
          input.value = input.value ? `${input.value}\n${promptText}` : promptText;
          const dk = input.getAttribute("data-draft-key") || "new-chat";
          state.drafts.set(dk, input.value);
          autoResizeTextarea(input);
          input.focus();
        }
      }
      showToast(`已插入模板「${tpl.title || tpl.cmd || ""}」`);
    },
  });
}

window.__WORKBENCH_ON_NATIVE_DESKTOP_EVENT__ = function handleNativeDesktopEvent(ev) {
  if (!ev || typeof ev !== "object") return;
  const evType = String(ev.type || "").trim();

  if (evType === "navigateChat" || evType === "openChat" || evType === "notificationClicked") {
    const cid = String(ev.chatId || "").trim();
    if (cid) {
      void navigateToReferencedChat(cid);
    } else if (evType === "notificationClicked") {
      openInboxPage({ force: true });
    }
    return;
  }

  if (evType === "quickEntrySubmitted" || evType === "quickEntryCreated") {
    const cid = String(ev.chatId || "").trim();
    void (async () => {
      try {
        const chRes = await api("/api/chats?summary=1");
        if (Array.isArray(chRes?.chats)) {
          const prevFull = new Map();
          for (const prev of state.chats) {
            if (prev && !prev._summary) prevFull.set(prev.id, prev);
          }
          state.chats = chRes.chats
            .map((summary) => {
              const old = prevFull.get(summary.id);
              return old && Number(old.updatedAt || 0) >= Number(summary.updatedAt || 0) ? old : summary;
            })
            .sort(compareCollabChatsDesc);
          renderSidebar();
        }
      } catch {}
      if (cid) {
        await navigateToReferencedChat(cid);
      }
    })();
    return;
  }

  if (evType === "screenshotCaptured" || evType === "screenCaptured") {
    if (ev.ok === false || ev.cancelled) {
      if (ev.error && !ev.cancelled) showToast(String(ev.error), true);
      return;
    }
    const att = ev.attachment;
    if (!att || typeof att !== "object") return;
    let draftKey = "new-chat";
    let ctrl = null;
    if (state.activeView?.kind === "chat" && state.activeView.id) {
      draftKey = `chat:${state.activeView.id}`;
      ctrl = state.chatComposerCtrls.get(state.activeView.id)?.t3Ctrl || null;
    }
    const existing = getDraftAttachments(draftKey);
    if (!existing.some((a) => a && a.id && a.id === att.id)) {
      setDraftAttachments(draftKey, [...existing, att]);
    }
    if (ctrl?.refreshAttachments) {
      ctrl.refreshAttachments();
    } else if (state.activeView?.kind === "chat" && state.activeView.id) {
      refreshChatComposerAttachments(state.activeView.id);
    } else {
      const strip = document.querySelector("#primaryPane [data-t3-attach-strip]");
      if (strip) {
        const list = getDraftAttachments(draftKey);
        strip.innerHTML = renderComposerAttachmentStripHtml(list);
        strip.classList.toggle("hidden", !list.length);
      }
      syncComposerSendStateForDraft(draftKey);
    }
    showToast(`已附加截屏：${att.name || "screenshot.png"}`);
    return;
  }

  if (evType === "downloadFinished") {
    const filename = String(ev.filename || "").trim() || "文件";
    const filePath = String(ev.path || "").trim();
    const dirLabel = String(ev.directory || "Downloads").trim() || "Downloads";
    showToast(
      `已下载到 ${dirLabel}：${filename}`,
      false,
      filePath
        ? {
            duration: 5000,
            action: {
              label: "在访达中显示",
              onClick: () => postNativeDesktopMessage({ type: "revealInFinder", path: filePath }),
            },
          }
        : undefined,
    );
    return;
  }

  if (evType === "downloadFailed") {
    const filename = String(ev.filename || "").trim();
    const errText = String(ev.error || "未知错误").trim();
    showToast(filename ? `下载失败（${filename}）：${errText}` : `下载失败：${errText}`, true);
  }
};

syncNativeMacWindowClasses();
applySidebarCollapsed(state.sidebarCollapsed, { persist: false, notifyLayout: false });
ensureWorkbenchDragRegions();
applyTheme(state.theme);
syncPreferenceControls();
bindEvents();
window.WorkbenchSelectionComment?.init?.({
  showToast,
  onDraftChange: (draftKey) => {
    syncComposerSendStateForDraft(draftKey);
  },
});
void loadPluginUiManifest();
loadInitialData();
connectSse();
