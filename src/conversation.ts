/**
 * Controlador por conversa (T42) e a runtime partilhada: a lógica que era
 * `ChatViewProvider` com um único anfitrião (a sidebar) passa a correr uma
 * instância por conversa — sidebar ou separador — sobre uma só
 * ligação/servidor. `ConversationController` guarda o estado de uma
 * conversa (sessão, fila, permissões, working set, chips…) e fala com o
 * webview dela; `ChatRuntime` guarda o que é único (a bridge, o catálogo
 * de modelos, o emissor dos documentos virtuais, o gestor de decorações do
 * editor, o terminal e o mapa de esforços) e encaminha os eventos da
 * bridge só ao controlador dono da sessão (`src/core/conversations.ts`).
 * Os anfitriões ficam em `src/chatView.ts` (sidebar) e `src/chatPanels.ts`
 * (separadores): cada um só liga um `vscode.Webview` a um controlador.
 */
import { randomBytes, randomUUID } from "node:crypto"
import * as path from "node:path"
import * as vscode from "vscode"
import type {
  BridgeEvent,
  IOpencodeBridge,
  IOpencodeServer,
  PromptPart,
  ProviderCatalog,
} from "./bridgeTypes"
import {
  fileToPart,
  implicitCandidateForEditor,
  relativePath,
  selectionToPart,
  symbolToParts,
  textToPart,
  type ChipWithPart,
} from "./context"
import { realPathResolver } from "./fsPaths"
import { imagesOfParts, toImageAttachment } from "./core/attachments"
import {
  buildCodeOnlyConfirmMessage,
  buildEditResendParts,
  canEditUserMessage,
  collectCodeChangesFromMessage,
  editedTextToSend,
  filesChangedBeforeMessage,
  isCheckpointVariant,
  hasCodeChangesFromMessage,
  PendingUserMessageIDs,
  perMessageFileChanges,
  reusableFileParts,
  type MessageFileChanges,
} from "./core/checkpoints"
import {
  COMMAND_PREVIEW_MAX_LENGTH,
  commandPreview,
  isShellLanguage,
  prepareRunInTerminal,
  TERMINAL_NAME,
  usableCodeText,
} from "./core/codeBlocks"
import { firstUserMessageStartedAt, validStartedAt } from "./core/composerBar"
import { contextLimitFor, SessionUsage } from "./core/contextUsage"
import {
  buildFeedbackPrompt,
  buildImplementPrompt,
  hasPlanTurn,
  lastPlanTurn,
  planDocumentName,
  planDocumentText,
} from "./core/planReview"
import {
  cleanEffortByModel,
  cleanVariants,
  cycleVariant,
  normalizeVariant,
  parseEffortArg,
  resolveVariantForModel,
} from "./core/effort"
import { assistantTextFromHistory, cleanCommitMessage } from "./core/commit"
import { ImplicitContextTracker } from "./core/implicitContext"
import { prepareInlineChat } from "./core/inlineChat"
import {
  InlineRequestTracker,
  nearestChangedLine,
  type InlineAnchor,
  type PendingInlineRequest,
} from "./core/inlineRequest"
import {
  addPendingDeleteIDs,
  cleanPendingDeleteIDs,
  deletablePendingIDs,
  excludeIds,
  isSessionGoneError,
  QUICK_CHAT_PENDING_KEY,
  removePendingDeleteIDs,
  shouldDeleteQuickSession,
  type QuickChatSessionOrigin,
} from "./core/quickChat"
import {
  fileChangeFromUiFileDiff,
  fileDiffFromFileChange,
  isEditTool,
  relativeDisplayPath,
} from "./core/inlineDiff"
import {
  fileChangeKey,
  findFileChange,
  mergeFileChanges,
  restoreBefore,
  toUiFileChange,
  undoActionFor,
  WorkingSet,
  type FileChange,
} from "./core/diff"
import {
  buildDiffCommentsPrompt,
  cleanReviewedStore,
  isReviewed as isFileReviewed,
  isTestFile,
  planChangesView,
  REVIEWED_KEY,
  setReviewed,
  withoutSession as reviewedWithoutSession,
} from "./core/changesView"
import {
  editorHunksForChange,
  fileChangeWithoutEditorHunk,
  mergeEditorFileChanges,
  reverseApplyEditorHunk,
} from "./core/editorChanges"
import { EditorChangesManager, type EditorChangeSnapshot } from "./editorDecorations"
import { safeExternalUrl } from "./core/links"
// T73: model picker grouping + proxy alias data (pure cores).
import { parseModelID, resolveModelOptions } from "./core/model"
import { aliasDetail, type ProviderAliases } from "./core/modelAliases"
import { showModelPicker, type ModelPickerResult } from "./modelPicker"
import type { ModelPickerRow } from "./core/modelPicker"
import type { ServerActivity, StatusBarSnapshot } from "./core/statusBar"
import {
  findModelOption,
  hasAssistantMessage,
  hasUserMessage,
  lastAssistantMessageID,
  lastUserMessageID,
  parseSlash,
  slashCommandOptions,
  toServerMessageID,
} from "./core/slash"
import {
  assistantTurnOf,
  BOOKMARKS_KEY,
  bookmarksForSession,
  cleanBookmarks,
  conversationToJson,
  conversationToMarkdown,
  exportFileName,
  makeBookmark,
  toggleBookmark as toggleBookmarkInList,
  turnToMarkdown,
  userTurnToMarkdown,
  type Bookmark,
} from "./core/export"
import {
  buildWorkspaceMentionExcludeGlob,
  EMPTY_MENTION_MAX_FILES,
  foldMentionQuery,
  FOLDER_MAX_BYTES,
  folderAttachmentText,
  folderCapWarning,
  immediateMentionItems,
  isEmptyMentionQuery,
  mentionItemsToFiles,
  mergeMentionItems,
  parseMentionQuery,
  problemsAttachmentText,
  symbolKindLabel,
  TERMINAL_MAX_LINES,
  terminalAttachmentText,
  toFileFolderMentionItems,
  toSymbolMentionItems,
  urlAttachmentText,
  workspaceMentionResults,
  type ProblemDiag,
} from "./core/mentions"
import {
  browserAttachmentText,
  browserChipLabel,
  cleanBrowserUrl,
  parseBrowserMention,
  PLAYWRIGHT_MCP_SERVER,
  PLAYWRIGHT_PRESET_LABEL,
  playwrightPresetConfig,
  projectHasPlaywrightMcp,
} from "./core/browser"
import {
  askBrowserUrl,
  attachPageScreenshot,
  playwrightNoticeAction,
  projectConfigValidJson,
  readProjectConfigs,
  ScreenshotSession,
  type BrowserHost,
} from "./browser"
import { normalizeDiagnostics, type DiagnosticLike } from "./core/codeActions"
import { hasDirtyDocument, isFileNotFoundError, isInsideFolders, parseFileRef } from "./core/paths"
import {
  autoReply,
  isPermissionMode,
  PendingPermissions,
  validatePermissionReply,
} from "./core/permissions"
import {
  MessageQueue,
  resolveSendDelivery,
  shouldPauseQueueOnError,
  shouldQueueMessage,
  type QueuedSend,
  type SendDelivery,
} from "./core/queue"
import {
  argvError,
  isValidMcpName,
  localMcpConfig,
  mcpCanAuthenticate,
  mcpCanConnect,
  mcpCanDisconnect,
  mcpHeaderNameError,
  mcpNameError,
  mcpProblemSummary,
  mcpRemoteUrlError,
  mergeMcpIntoProjectConfig,
  parseProjectConfigOrEmpty,
  remoteMcpConfig,
  type McpServerConfig,
} from "./core/mcp"
import { parseShellInput, shellBubbleText } from "./core/shell"
import {
  agentFileTemplate,
  cleanAgentFileName,
  defaultAgentName,
  isKnownPrimaryAgent,
  normalizeAgentName,
  resolveActiveAgent,
} from "./core/agents"
import {
  cleanMaxSessions,
  cleanRenameTitle,
  forkTitle,
} from "./core/sessions"
import {
  SESSION_META_KEY,
  cleanAutoArchiveDays,
  cleanSessionMeta,
  cleanSessionRetention,
  mergeSessionMeta,
  pruneSessionMeta,
  sessionPickRows,
  sessionsToAutoArchive,
  sessionsToRetain,
  withSessionMeta,
  type OrganizedSession,
  type SessionMeta,
} from "./core/sessionOrganize"
import {
  RuleSendTracker,
  parseQuickMemory,
  rulePartText,
  withRuleParts,
  type SelectedRule,
} from "./core/rules"
import {
  offerAddRuleToInstructions,
  rulesForPrompt,
  runQuickMemory,
  showMemoryPicker,
  type MemoryHost,
} from "./memory"
import { GraphBuilder, readGraphSnapshot } from "./graphBuild"
import { showPluginsPanel, importClaudeCodePlugin, type PluginsHost } from "./plugins"
import { TracesServer } from "./traces"
import { showModal } from "./testHooks"
// T59: side questions (/btw) — pure helpers + the fork owner.
import { withoutSideQuestionSessions } from "./core/sideQuestions"
import { SideQuestionOwner, cleanupSideQuestionSessions } from "./sideQuestions"
import {
  classifyPermission,
  cleanupClassifierSessions,
  consumeClassifierEvent,
  withoutClassifierSessions,
} from "./autoMode"
import {
  appendRecentUserText,
  denyReason as autoDenyReason,
  isTypedUserText,
  makeInsideChecker,
  pendingCardsToShow,
  requestSubject,
} from "./core/autoMode"
import {
  addPermissionRule,
  applyPermissionRules,
  deletePermissionRule,
  editPermissionRule,
  listPermissionRules,
  permissionActionLabel,
  validatePermissionRuleInput,
  weakenedDenies,
  type ExpectedPermissionRule,
  type PermissionRuleRow,
  type WeakenedDeny,
} from "./core/permissionRules"
import { parseProjectConfig } from "./core/mcp"
import { PROJECT_CONFIG_JSONC_ONLY_MESSAGE } from "./core/projectConfig"
import { listOutputStyles, readCustomStyleByID } from "./outputStyle"
import {
  allOutputStyles,
  buildStatusLinePayload,
  builtinStyleInstruction,
  DEFAULT_STYLE_ID,
  findOutputStyle,
  isCustomStyleID,
  isDefaultStyleID,
  styleIDForSession,
  styleMapCopiedToFork,
  styleMapWithStyle,
  styleMapWithoutSession,
  type CustomStyleFile,
  type OutputStyleInfo,
} from "./core/outputStyle"
import { StatusLineRunner, gitBranchOf } from "./statusLine"
import { DictationController, type DictationHost } from "./voice"
import { DiffCommentsManager, type DiffCommentHost } from "./diffComments"
import { InheritedGrants, SessionAncestry } from "./core/subagentPermissions"
import {
  decidePermissionAfterHook,
  interpretStopHook,
  interpretSubmitHooks,
  maySubmissionGoOut,
  nextStopCount,
  stopHookPrompt,
  stopLoopAllows,
} from "./core/hooks"
import { HookRunner } from "./hooks"
import { offerRestartAfterConfigWrite, updateProjectConfig } from "./projectConfig"
// T63: tarefas em execução (derivação pura + tempo decorrido).
import { isRunningChildSession, runningTasks, taskElapsedLabel, type RunningTask } from "./core/tasks"
import { ConversationRegistry, routeEvent } from "./core/conversations"
import { isSubagentQuestion, validateQuestionAnswers } from "./core/questions"
import type {
  AgentName,
  ContextChip,
  FromWebview,
  ModelOption,
  PermissionMode,
  PermissionRequest,
  QuestionRequest,
  ToWebview,
  UiAgentInfo,
  UiAgentsList,
  UiBookmark,
  UiFileChange,
  UiMcpServer,
  UiPart,
  UiMentionItem,
  UiPlanReview,
  UiSideQuestion,
  UiRunningTask,
  UiTodo,
} from "./protocol"

type MakeBridge = (baseUrl: string, password: string, directory: string) => IOpencodeBridge

// T73: whether two alias snapshots differ (deep compare of the entries).
function aliasDataChanged(
  a: Map<string, ProviderAliases>,
  b: Map<string, ProviderAliases>,
): boolean {
  if (a.size !== b.size) return true
  for (const [providerID, data] of a) {
    const other = b.get(providerID)
    if (!other || JSON.stringify(data.entries) !== JSON.stringify(other.entries)) return true
  }
  return false
}

const DEFAULT_MODELS: ModelOption[] = [{ label: "executor · proxy", modelID: "gateway/executor" }]

/** Chave em `workspaceState` onde se guarda a sessão activa, para a repor ao reabrir o VS Code. */
export const ACTIVE_SESSION_KEY = "opencodeChat.activeSessionID"

/** Tipo de conversa (T42): a sidebar é a principal; os separadores são painéis. */
export type ConversationKind = "sidebar" | "panel" | "quick"

/** Opções de um controlador novo, dadas pelo anfitrião (sidebar ou separador). */
export interface ConversationOptions {
  kind: ConversationKind
  /** Sessão a retomar já (separador restaurado/movido); sem ela, uma nova. */
  initialSessionID?: string
  /** Foca o anfitrião desta conversa (a vista ou o painel dela). */
  focus?: () => void | Promise<void> | Thenable<void>
  /**
   * Abre uma sessão nova já existente num separador do editor (T47,
   * "Abrir num separador" depois de /fork ou de "Ramificar aqui"): dado
   * pelo ChatPanelManager, que o regista na runtime. Ausente = sem
   * separadores (a oferta da notificação fica só no "Mudar para aqui").
   */
  openSessionInEditor?: (sessionID: string, title?: string) => Promise<void>
  /**
   * O anfitrião está no ecrã? Os webviews ficam vivos escondidos
   * (`retainContextWhenHidden`), por isso "pronto" não quer dizer "visível":
   * é isto que decide o aviso de uma pergunta do agente.
   */
  isVisible?: () => boolean
  /**
   * O anfitrião ganhou foco (T49): a runtime regista esta conversa como a
   * visível, para os comandos de navegação do transcript (find/prompt/
   * code-block) irem para o sítio certo com vários separadores abertos.
   */
  onFocused?: () => void
}

/**
 * Opções de um controlador novo, dadas pelo anfitrião (sidebar ou separador).
 * (Ver a interface `ConversationOptions` abaixo.)
 */

// T67: opções partilhadas de uma runtime de worktree (segundo servidor).
/** Extra constructor options of a runtime (T67 worktree + T71 dictation). */
export interface RuntimeOptions {
  /** Raiz da worktree: passa a ser a `cwd` e a pasta validada desta runtime. */
  worktreeRoot?: string
  /** Gestor partilhado de decorações do editor (o da runtime principal). */
  sharedEditorChanges?: EditorChangesManager
  /** Shared diff-comments manager (T69): ONE in the whole extension. */
  diffComments?: DiffCommentsManager
  /** Gestor partilhado de terminais: a subscrição/entrega é da runtime principal. */
  sharedTerminalCapture?: boolean
  /** The ONE extension-wide dictation controller (T71, from `extension.ts`). */
  dictation?: DictationController
}

/** Options of a worktree runtime (T67): a `RuntimeOptions` with a root. */
export interface WorktreeRuntimeOptions extends RuntimeOptions {
  worktreeRoot: string
}

/**
 * Chave em `workspaceState` do mapa de esforços guardados por modelo
 * (T41: `"provider/modelo"` -> variante): preferência de utilização, não
 * uma definição de segurança — por isso vive no estado do workspace e
 * não em `configuration`.
 */
const EFFORT_BY_MODEL_KEY = "opencodeChat.effortByModel"

/**
 * Chave em `workspaceState` do mapa de agentes guardados por conversa
 * (T52: controlador -> nome do agente primário): a escolha é da conversa,
 * como a sessão activa da sidebar, por isso vive no estado do workspace
 * em vez de na configuração. Sem entrada, vale o `opencodeChat.defaultAgent`.
 */
const AGENT_BY_CONVERSATION_KEY = "opencodeChat.agentByConversation"

/**
 * Chave em `workspaceState` do mapa de estilos de saída guardados por
 * sessão (T70: id da sessão -> id do estilo): a escolha é da sessão, como
 * a do agente, por isso vive no estado do workspace. Sem entrada vale o
 * "Padrão" (`default`); uma sessão nova começa sempre no "Padrão".
 */
const OUTPUT_STYLE_BY_SESSION_KEY = "opencodeChat.outputStyleBySession"

/** Agente guardado de uma conversa; texto aparado não vazio, ou `undefined`. */
function savedAgentForConversation(
  map: unknown,
  conversationID: string,
): AgentName | undefined {
  if (!map || typeof map !== "object" || Array.isArray(map)) return undefined
  const value = (map as Record<string, unknown>)[conversationID]
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** Caracteres guardados da saída de cada terminal (T58); só a cauda interessa. */
const TERMINAL_RAW_MAX = 128 * 1024

/** Remove sequências ANSI da saída do terminal (T58). */
function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;:?]*[A-Za-z]/g, "")
}

/**
 * É o erro `session.error` de um abort (T55): o servidor 1.19.6 emite
 * `MessageAbortedError` ("Aborted") quando uma volta é parada, seguido de um
 * `idle`. Ver o comentário em `onEvent` sobre a pausa da fila neste caso.
 */
function isAbortError(ev: BridgeEvent): boolean {
  return ev.kind === "error" && ev.aborted === true
}

/** Cancelamento de uma sessão temporária (T60): distinto para o chamador calar. */
const TEMP_CANCELLED = Symbol("temp-cancelled")
function tempCancelledError(): Error & { [TEMP_CANCELLED]: true } {
  const err = new Error("Cancelado.") as Error & { [TEMP_CANCELLED]: true }
  ;(err as unknown as Record<symbol, boolean>)[TEMP_CANCELLED] = true
  return err
}
function isTempCancelledError(err: unknown): boolean {
  return typeof err === "object" && err !== null && (err as Record<symbol, unknown>)[TEMP_CANCELLED] === true
}

/**
 * Caminho candidato de uma tool de edição (T37), para casar a part com a
 * alteração do working set quando ela não traz diff: o `filePath` do
 * input (JSON truncado pela bridge, mas o caminho vem no início) ou, na
 * falta dele, o título da tool (o basename que o servidor põe, ex.:
 * `"existente.txt"` — o `find` do working set só casa sufixo único).
 */
function toolFileHint(part: Extract<UiPart, { type: "tool" }>): string | undefined {
  if (typeof part.input === "string" && part.input.trim() !== "") {
    try {
      const rec = JSON.parse(part.input) as Record<string, unknown>
      for (const key of ["filePath", "filepath", "path", "file", "filename"]) {
        const v = rec[key]
        if (typeof v === "string" && v.trim() !== "") return v.trim()
      }
    } catch {
      // Input truncado/ilegível: cai para o título.
    }
  }
  return typeof part.title === "string" && part.title.trim() !== "" ? part.title.trim() : undefined
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * T67: ficheiros (limitados) de uma árvore de worktree, para a lista
 * `@` de query vazia (o `findFiles` do workspace não vê a worktree, que
 * está fora das pastas abertas). Percorre a árvore com `fs.readdir`,
 * ignorando pastas ocultas e `node_modules`, até `limit` ficheiros.
 */
async function listWorktreeFiles(root: string, limit: number): Promise<vscode.Uri[]> {
  const { default: fsp } = await import("node:fs/promises")
  const out: vscode.Uri[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (out.length >= limit || depth > 8) return
    let entries: import("node:fs").Dirent[]
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (out.length >= limit) return
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, depth + 1)
      else if (entry.isFile()) out.push(vscode.Uri.file(full))
    }
  }
  await walk(root, 0)
  return out
}

/** `opencodeChat.maxSessions`: sessões guardadas e mostradas (0 = sem limite). */
function maxSessionsSetting(): number {
  return cleanMaxSessions(vscode.workspace.getConfiguration("opencodeChat").get("maxSessions"))
}

/** `opencodeChat.sessionRetention` (T57): arquivar (omissão) ou apagar além do limite. */
function sessionRetentionSetting(): "archive" | "delete" {
  return cleanSessionRetention(vscode.workspace.getConfiguration("opencodeChat").get("sessionRetention"))
}

/** `opencodeChat.autoArchiveDays` (T57): arquivar sessões sem atividade há N dias (0 = desligado). */
function autoArchiveDaysSetting(): number {
  return cleanAutoArchiveDays(vscode.workspace.getConfiguration("opencodeChat").get("autoArchiveDays"))
}

/** Espera máxima pela resposta da sessão temporária da mensagem de commit (T25). */
const COMMIT_TIMEOUT_MS = 180_000

/** Espera máxima do comando de teste interno pelo texto do assistente (T30). */
const TEST_PROMPT_TIMEOUT_MS = 180_000

/** Resultado de `testEnsureConnected` (T30): o servidor está de pé e há sessão. */
export interface TestServerResult {
  running: boolean
  sessionID: string
}

/**
 * Resultado de `testSendPrompt` (T30): as parts do assistente recebidas do
 * servidor para o turno enviado (do histórico convertido pela bridge, já
 * finais — não os deltas em streaming), o texto delas e se o servidor
 * continuava de pé no fim.
 */
export interface TestPromptResult {
  sessionID: string
  text: string
  parts: UiPart[]
  serverRunning: boolean
}

export class ConversationController implements vscode.Disposable {
  /** A runtime partilhada (bridge, catálogo, decorações…) que serve todas as conversas. */
  readonly runtime: ChatRuntime
  /** Identidade única desta conversa no registo (`sidebar` ou `panel-…`). */
  readonly id: string
  /** Anfitrião: a sidebar (principal) ou um separador do editor. */
  readonly kind: ConversationKind
  private readonly focusHost: ConversationOptions["focus"]
  private readonly hostVisible: ConversationOptions["isVisible"]
  /** Abre uma sessão já ramificada num separador (T47), dado pelo anfitrião. */
  private readonly openSessionInEditorHost: ConversationOptions["openSessionInEditor"]
  /** Anfitrião ganhou foco (T49): a runtime regista a conversa visível. */
  private readonly hostFocused: ConversationOptions["onFocused"]
  /**
   * Chat rápido (T60): esta conversa é efémera — a sessão que ela própria
   * criar é apagada ao fechar (a menos que o utilizador clique "Manter").
   * As que só adoptou (lista/fork/retoma) nunca entram no conjunto próprio.
   */
  readonly isQuickChat: boolean
  /** Sessões criadas por esta quick chat (ids próprios, apagáveis ao fechar). */
  private readonly quickCreated = new Set<string>()
  /** `true` depois de "Manter": a sessão fica e nunca é apagada. */
  private quickKept = false
  /**
   * Sessão a retomar quando a ligação (re)nasce: a inicial de um separador
   * restaurado/movido e, depois, a última sessão deste controlador — é o
   * que religa um separador à sua sessão depois de um restart do servidor.
   * A sidebar não o usa: a dela vem do `workspaceState`.
   */
  private desiredSessionID: string | undefined
  /** Título da sessão conhecido (para o título do separador, T42). */
  sessionTitle: string | undefined
  private webview: vscode.Webview | undefined
  private webviewReady = false
  private disposed = false
  private queue: ToWebview[] = []
  private chips = new Map<string, ChipWithPart>()
  /** Saída recente dos terminais (T58): vive na runtime (uma subscrição só). */
  private terminalOutputLines(terminal: vscode.Terminal): string[] {
    return this.runtime.terminalOutputLines(terminal)
  }

  /**
   * T67: pastas contra as quais esta conversa valida caminhos (a raiz
   * da worktree quando a runtime é de worktree; senão, as do workspace).
   * A guarda é a mesma `isInsideFolders` — só muda o conjunto validado.
   */
  private validationFolders(): string[] {
    return this.runtime.validationFolders()
  }

  /**
   * T67: pasta base para caminhos relativos desta conversa (a raiz da
   * worktree, ou a primeira pasta do workspace na runtime principal).
   */
  private baseFolder(): vscode.WorkspaceFolder | undefined {
    const root = this.runtime.worktreeRoot
    if (root) return { uri: vscode.Uri.file(root), name: "worktree", index: 0 }
    return vscode.workspace.workspaceFolders?.[0]
  }
  /**
   * Chips de contexto de cada bolha do utilizador desta vista (T54):
   * fotografia `{messageID -> chips}` no envio ao vivo/normal, para o
   * editor inline os mostrar em leitura. Sem entrada (histórico reposto
   * ou bolha sem chips), a edição mostra só o texto.
   */
  private userBubbleChips = new Map<string, ContextChip[]>()
  private sessionID: string | undefined
  private messageSub: vscode.Disposable | undefined
  /**
   * Ids de mensagens/parts já mostradas ao webview desta conversa, por
   * ordem de chegada (só para os comandos internos de teste do T42:
   * provar que o que cada conversa pinta é só dela). Acumula de propósito:
   * um `sessionReset` não apaga a prova do que já foi pintado.
   */
  private readonly renderedIDs: string[] = []

  /** A bridge partilhada da runtime (uma só ligação para todas as conversas). */
  private get bridge(): IOpencodeBridge | undefined {
    return this.runtime.bridge
  }

  /** O servidor partilhado (a runtime é quem o arranca/para). */
  private get server(): IOpencodeServer {
    return this.runtime.server
  }

  /** Contexto da extensão, via runtime (o estado do workspace é único). */
  readonly context: vscode.ExtensionContext
  /** Canal de saída, via runtime. */
  readonly output: vscode.OutputChannel

  /** Sessão actual desta conversa, para anfitriões e testes. */
  get activeSessionID(): string | undefined {
    return this.sessionID
  }

  /** O agente desta conversa está ocupado? (encaminhamento puro, T42) */
  get isBusy(): boolean {
    return this.busy
  }

  /** Esta conversa já foi desligada? (anfitrião fechado: nada mais se posta) */
  get isDisposed(): boolean {
    return this.disposed
  }
  private busy = false
  /** Permissões pendentes da sessão activa, para repor no webview recriado (o SDK v1 não as lista). */
  private readonly pending = new PendingPermissions()
  /**
   * Ids provisórios das mensagens enviadas ao vivo nesta sessão, por
   * associar ao id real do servidor (T17): é o que liga a bolha otimista
   * ao `message.updated` do utilizador, para o "Voltar a este ponto"
   * funcionar logo na primeira conversa e não só no histórico reposto.
   */
  private readonly pendingUserMessages = new PendingUserMessageIDs()
  /**
   * Mensagens escritas com o agente ocupado (T18): ficam em fila, visíveis e
   * removíveis no webview, e são enviadas uma a uma quando a sessão passa a
   * `idle`. Parar o agente limpa a fila; trocar de sessão também (`setSessionID`).
   */
  private readonly messageQueue = new MessageQueue()
  /** Um dreno da fila em curso: dois eventos `idle` seguidos não disparam dois envios. */
  private drainingQueue = false
  /** Última lista de tarefas da sessão activa (`todo.updated`/`session.todo`), para repor no webview recriado. */
  private todos: UiTodo[] = []
  /**
   * Início da sessão activa para a pílula de tempo (T35): epoch (ms) da
   * primeira mensagem do utilizador — do `time.created` dela no histórico
   * reposto, ou do momento do primeiro envio ao vivo. `undefined` enquanto
   * a sessão não tem mensagens; recomeça a cada troca de sessão
   * (`setSessionID`).
   */
  private sessionStartedAt: number | undefined
  /**
   * Modo de permissão actual (T14): a extensão é quem auto-responde, por isso
   * o modo vive aqui — só em memória, nunca em `workspaceState`. Cada arranque
   * da extensão começa em `ask` (como o Claude Code): um `acceptEdits`
   * esquecido entre sessões aprovaria edições sem ninguém presente.
   */
  private permissionMode: PermissionMode = "ask"
  /**
   * Agentes configurados do servidor para esta conversa (T52): a lista da
   * pílula do agente (`primary`) e a completa do `/agents`, lidas uma vez
   * por ligação pela runtime. Sem leitura ainda (servidor a arrancar ou
   * leitura falhada), a pílula cai para `build`/`plan` e o agente activo
   * resolve-se pelo guardado/predefinido como antes.
   */
  private agentsList: UiAgentsList | undefined
  private agentsPromise: Promise<UiAgentsList> | undefined
  /** IDs com auto-resposta em curso ou à espera do `permission.replied`: nunca se responde duas vezes. */
  private readonly autoReplied = new Set<string>()
  /**
   * Perguntas da tool `question` abertas nesta conversa (da sessão activa ou
   * de um subagente dela), por id: o agente está parado à espera. Saem com
   * `questionResolved`; o cartão do webview repõe-se daqui.
   */
  private readonly questions = new Map<string, QuestionRequest>()
  /** Perguntas de subagentes já recusadas sem cartão (para não recusar duas vezes). */
  private readonly autoRejectedQuestions = new Set<string>()
  /**
   * Uso da sessão activa para o cabeçalho (T15): tokens da última resposta e
   * custo acumulado, alimentado pelos `step-finish` ao vivo e pelo histórico
   * reposto. Recomeça do zero ao mudar de sessão (`setSessionID`).
   */
  private readonly usage = new SessionUsage()
  /**
   * `"provider/modelo"` da última resposta conhecida (do envio ao vivo ou da
   * última mensagem do assistente no histórico): é contra o limite deste
   * modelo que a percentagem é calculada. Sem modelo conhecido, o cabeçalho
   * mostra só tokens e custo.
   */
  private usageModelID: string | undefined
  /**
   * Ficheiros alterados pela sessão activa (T20), com os patches do
   * `session.diff`: é daqui que vêm o documento virtual `opencode-before:`
   * do "Ver diff" e o conteúdo reposto pelo "Desfazer". Recomeça do zero ao
   * mudar de sessão (`setSessionID`).
   */
  private readonly changes = new WorkingSet()
  /**
   * Decorações/CodeLens das alterações no editor (T38): o gestor é único e
   * vive na runtime (regista comandos globais, não pode multiplicar-se por
   * conversa); ele pinta a agregação de todas as conversas e devolve cada
   * clique ao controlador dono do ficheiro. Aqui é só a porta de entrada.
   */
  get editorChanges(): EditorChangesManager {
    return this.runtime.editorChanges
  }
  /**
   * Parts de tools de edição mostradas sem diff (T37): ficam aqui até uma
   * fotografia do `session.diff` trazer o ficheiro, altura em que voltam a
   * ser enviadas já com o `UiFileDiff` da reserva. Por id de part, só as
   * que ainda não têm diff; cai com a sessão (`setSessionID`).
   */
  private readonly diffBackfill = new Map<string, UiPart>()
  /**
   * Alterações que só existem no metadata das tools de edição (T38,
   * revisão): por id de part, o `FileChange` sintetizado do `UiFileDiff`
   * do metadata (`state.metadata.filediff`/`diff`, T37). Servem as
   * decorações/CodeLens do editor onde o working set não tem entrada —
   * em workspaces sem git o OpenCode não guarda snapshots e o
   * `session.diff` vem vazio, por isso sem isto o editor nunca pintava.
   * Não entram na lista do webview (`fileChanges`): só mandam no editor,
   * e o working set ganha sempre que conhece o ficheiro (ver
   * `editorFileChanges`). Caem com a sessão (`setSessionID`), ao Manter
   * e ao Desfazer bem-sucedidos.
   */
  private readonly metadataDiffs = new Map<string, FileChange>()
  /**
   * Conteúdo de antes já reconstruído por ficheiro (chave de `fileChangeKey`):
   * o texto quando o patch bate no ficheiro actual, `undefined` quando já
   * não bate (o ficheiro mudou depois do agente). A ausência na mapa quer
   * dizer "ainda não calculado" — ver `resolveBefore`.
   */
  private readonly beforeByKey = new Map<string, string | undefined>()
  /** T69: um envio de comentários dos diffs em curso — dois cliques seguidos não enviam duas vezes. */
  private sendingDiffComments = false
  /**
   * Conteúdo proposto pelo "Aplicar ao ficheiro" (T24), por ficheiro
   * (chave de `fileChangeKey` do caminho absoluto): é o que serve o
   * documento virtual `opencode-apply:` do lado direito do diff que se
   * mostra antes de gravar — o mesmo padrão do `opencode-before:` do
   * T20, servido por este provider. Fica guardado depois de aplicar ou
   * cancelar, para um diff já aberto continuar a mostrar o proposto tal
   * como foi confirmado; o próximo "Aplicar" ao mesmo ficheiro
   * substitui-o.
   */
  private readonly proposedByKey = new Map<string, string>()
  /** Um "Aplicar ao ficheiro" com diff/confirmação em curso: um segundo clique não abre outro diff por cima. */
  private applyingCodeBlock = false
  /** Um "Correr no terminal" à espera de confirmação: outro clique não manda o texto outra vez para o terminal. */
  private confirmingTerminalRun = false
  /** Avisos de mudança dos documentos virtuais (T20): emissor único da runtime. */
  private get beforeEmitter(): vscode.EventEmitter<vscode.Uri> {
    return this.runtime.beforeEmitter
  }
  /**
   * Sugestão de contexto implícito (T21): o rastreador puro guarda a última
   * sugestão mostrada e diz quando ela muda (para não avisar o webview por
   * cada movimento do cursor); `implicitItem` é o chip já construído dessa
   * sugestão, pronto a activar com um clique — a selecção é lida do editor
   * a cada actualização, por isso activar nunca manda texto velho.
   */
  private readonly implicitTracker = new ImplicitContextTracker()
  private implicitItem: ChipWithPart | undefined
  /** Subscrições do contexto implícito (editor activo, selecção, configuração). */
  private readonly implicitSubs: vscode.Disposable[]
  /**
   * Pedidos inline entregues nesta conversa (T60): UM rastreador ordenado
   * com semântica de `idle` — o "a trabalhar…", a primeira edição desta
   * volta, a base de patches da entrega e o fim sem abrir o diff. Nasce na
   * entrega (`deliverPrompt`), nunca na fila; cai com a sessão, a ligação e
   * os erros que cancelam a volta — ver `InlineRequestTracker` em
   * `src/core/inlineRequest.ts` (substitui a antiga dupla contabilidade
   * `InlineDiffWaiter` + tracker, que resolvia pedidos a meio da volta).
   */
  private readonly inlineRequests = new InlineRequestTracker()
  /** Pedidos inline com a decoração "a trabalhar…" mostrada (para retirar sempre). */
  private readonly inlineWorkingShown = new Set<number>()
  /**
   * Regras já enviadas por sessão (T66): uma regra casada é anexada uma só
   * vez por sessão; o registo só entra depois de o servidor aceitar o
   * prompt (`deliverPrompt`) e cai no revert/compactação, quando o texto
   * da regra sai do contexto.
   */
  private readonly ruleTracker = new RuleSendTracker()

  /**
   * Catálogo de `config.providers` da ligação actual (T26/T15): vive na
   * runtime — UMA leitura por ligação para todas as conversas.
   */
  private get catalog(): ProviderCatalog | undefined {
    return this.runtime.catalog
  }
  private get catalogPromise(): Promise<ProviderCatalog> | undefined {
    return this.runtime.catalogPromise
  }
  // T73: snapshot of the model picker of this conversation (test hook):
  // the rows it holds, whether it is open, its typed text, and the last
  // `modelAliases` message really posted to this webview (recorded in
  // `postModelAliases`, never recomputed).
  private pickerTestState: {
    open: boolean
    control?: { value: () => string; setValue: (text: string) => void }
    rows: ModelPickerRow[]
  } = { open: false, rows: [] }
  private lastPostedModelAliases: { modelID: string; model: string | null; detail: string }[] = []
  /** Sets the text of the open model picker (T73, tests only). */
  modelPickerTestType(text: string): void {
    if (this.pickerTestState.open) this.pickerTestState.control?.setValue(text)
  }
  /** Snapshot for `_test.modelPicker`: open/value/rows + recorded aliases + active model. */
  modelPickerTestSnapshot(): {
    open: boolean
    value: string
    rows: ModelPickerRow[]
    aliases: { modelID: string; model: string | null; detail: string }[]
    activeModelID: string | undefined
  } {
    return {
      open: this.pickerTestState.open,
      value: this.pickerTestState.open ? (this.pickerTestState.control?.value() ?? "") : "",
      rows: this.pickerTestState.rows,
      aliases: this.lastPostedModelAliases,
      activeModelID: this.activeModelID,
    }
  }
  /**
   * Barra de estado (T26): actividade do servidor e modelo do seletor
   * (`activeModelID`, o último `selectModel` do webview ou o escolhido por
   * `/model`; o primeiro da lista enquanto nada foi escolhido nesta execução).
   * Quem pinta é o `extension.ts`, através de `onStatusBar`.
   */
  private serverActivity: ServerActivity = "off"
  private activeModelID: string | undefined
  /**
   * Esforço guardado por modelo (T41): mapa único da runtime, persistido no
   * `workspaceState` — a escolha é do utilizador por modelo, não da conversa.
   */
  private get effortByModel(): Record<string, string> {
    return this.runtime.effortByModel
  }
  private set effortByModel(next: Record<string, string>) {
    this.runtime.effortByModel = next
  }
  /**
   * Variante do prompt ao vivo em curso (T41): a que `deliverPrompt` (ou
   * um comando do projeto) enviou nesta volta, para a anexar aos
   * `step-finish` dela e fechar a linha de total do turno. Nasce e morre
   * com a volta: o próximo envio substitui-a, o `idle` e a troca de
   * sessão limpam-na.
   */
  private liveTurnVariant: string | undefined

  // ----- T56: revisão do plano -----
  /**
   * Barra de revisão do plano desta sessão (T56): o último turno de texto
   * produzido em modo Plan, com o texto original do plano e se o documento
   * foi aberto. Nasce no `idle` de um turno Plan (ou na reposição, quando o
   * último turno já é um plano); cai com a sessão (`setSessionID`), com o
   * "Rejeitar" e com o "Implementar". Guardar o texto original em memória —
   * e não relê-lo do documento — é o que permite o diff do feedback sem
   * depender de o untitled ainda estar aberto.
   */
  /** Acorda o "Parar e enviar" (T55) quando a volta parada chega a `idle`. */
  private abortHandoff: (() => void) | undefined
  /**
   * Até quando ignorar um `idle` sem `busy` a seguir a um envio. O servidor
   * repete o `idle` no fim de cada volta; um repetido que chegue já com a
   * mensagem seguinte entregue dava-a como acabada e drenava outra.
   */
  private staleIdleUntil = 0
  /** Turno de plano rejeitado (T56): a barra dele não volta a aparecer. */
  private rejectedPlanID: string | undefined
  /** Modo de permissão antes de entrar no Plan (T56), reposto ao implementar. */
  private modeBeforePlan: PermissionMode = "ask"
  private planReviewState:
    | { messageID: string; originalText: string; opened: boolean }
    | undefined
  /** Agente efectivo da última volta ao vivo (T56): o `idle` só mostra a barra se ela correu com `plan`. */
  private liveTurnAgent: AgentName | undefined

  // ----- T62: hooks do ciclo de vida -----
  /** Últimas linhas de aviso para o comando de teste (T62): as `noticeRow` desta conversa. */
  private readonly hookNotices: { level: "info" | "warning"; text: string }[] = []
  /** Serializa os `UserPromptSubmit` desta conversa: dois envios seguidos mantêm a ordem. */
  private hookSubmitChain: Promise<void> = Promise.resolve()
  /** Sessão já com `SessionStart` corrido (uma vez por id); contexto guardado quando o prompt falha. */
  private readonly hookSessionStarted = new Set<string>()
  /** Contexto de `SessionStart` guardado para o próximo prompt, por sessão. */
  private readonly hookSessionContext = new Map<string, string>()
  /** Chamadas de tool já com `PostToolUse` corrido (o servidor repete as parts). */
  private readonly hookPostDone = new Set<string>()
  /** Volta entregue à espera do fim para o hook `Stop`: modelo/agente efectivos do envio. */
  private stopArmed: { sessionID: string; modelID: string; agent: AgentName; variant?: string } | undefined
  /** Reentradas `Stop` seguidas nesta conversa (máx. 3; cada mensagem do utilizador repõe). */
  private stopCountInRow = 0
  /** Volta cancelada por abort/erro: o `Stop` não corre para ela. */
  private stopTurnAborted = false
  /** `Stop` de uma volta em curso: só uma corrida de cada vez. */
  private stopRunning = false
  /**
   * Contador de actividade da conversa (T62): cada entrega, cada submissão
   * e cada "Parar" o incrementa. Só o `Stop` o usa: compara-o antes/depois
   * do hook — um valor diferente quer dizer que algo aconteceu entretanto
   * (o utilizador enviou ou parou, ou a volta curta já acabou) e o resultado
   * é lixo. Nunca decide cancelamentos (ver `hookStops`).
   */
  private hookActivity = 0
  /**
   * Contador de "Parar" premidos (T62 round 3): só o `case "abort"` o sobe,
   * e só ele cancela submissões e repostas. Uma segunda submissão durante o
   * hook da primeira, ou um dreno da fila, nunca o toca — por isso nunca
   * descartam a primeira. O valor de uma submissão tira-se em `send`, para
   * o "Parar" cancelar também as que esperam em `hookSubmitChain`.
   */
  private hookStops = 0
  /**
   * Pedidos de permissão com resposta manual em curso (`permissionReply`
   * T62): o hook `PreToolUse` a correr não pode responder também. Sai se a
   * resposta manual falhar, para o utilizador poder voltar a responder.
   */
  private readonly manualReplied = new Set<string>()

  // ----- T59: side questions (/btw) -----
  /**
   * Dono do fork da pergunta lateral desta conversa (T59): um por conversa,
   * criado aqui com a ponte da ligação actual para as auto-recusas. Os
   * eventos do fork são consumidos por ele antes de qualquer
   * encaminhamento (ver `ChatRuntime.dispatchBridgeEvent`).
   */
  readonly sideQuestions: SideQuestionOwner = new SideQuestionOwner({
    post: (snap) => {
      this.lastSideCard = snap as UiSideQuestion
      this.post({ type: "sideQuestion", card: snap as UiSideQuestion })
    },
    log: (message) => this.output.appendLine(message),
    bridge: () => this.bridge,
  })
  // ----- T68: browser (Playwright) -----
  /** Active temporary screenshot session of this conversation, if any (T68). */
  private screenshotSession: ScreenshotSession | undefined
  /** A screenshot capture is already running in this conversation (T68). */
  private screenshotInProgress = false
  // ----- T63: tarefas em execução + notificação de fundo -----
  /**
   * Tarefas em execução derivadas das parts desta sessão (T63): a
   * fotografia completa que vai ao webview (`runningTasks`) e de que sai a
   * lista do `/tasks`. Recalculada nas parts ao vivo, no histórico reposto
   * e no resync; o início de cada tarefa vem do mapa da bridge
   * (`toolStartedAt`) quando conhecido.
   */
  private runningTaskList: RunningTask[] = []
  /**
   * Volta corrente notificada ou não (T63): um turno pode emitir vários
   * `idle` (o servidor repete-os) e só o primeiro notifica. `busy` arma a
   * próxima volta; um abort do utilizador desarma a notificação da volta
   * parada. Sem `busy` visto (sessão retomada já idle), nada notifica.
   */
  private turnNotificationArmed = false
  /** Integration tests only: last side card posted and last "Concluído" notice shown. */
  private lastSideCard: UiSideQuestion | undefined
  private lastFinishNotice: string | undefined
  private turnAbortedByUser = false
  /** Definição `opencodeChat.notifyOnFinish` (T63), lida na altura da notificação. */
  private notifyOnFinishSetting(): boolean {
    const v = vscode.workspace.getConfiguration("opencodeChat").get("notifyOnFinish")
    return typeof v === "boolean" ? v : true
  }

  // ----- T70: estilo de saída + linha de estado -----
  /**
   * Corredor da linha de estado personalizada (T70): um por conversa. Corre
   * em fundo (nunca atrasa um turno) e posta `statusLine` com a primeira
   * linha limpa; `""` esconde a linha no compositor.
   */
  private statusLineRunner: StatusLineRunner | undefined
  /**
   * Corredor da linha de estado (T70), criado preguiçosamente (precisa da
   * runtime) e só quando há algo para mostrar: `dispose()` usa o campo
   * opcional, nunca cria um corredor só para o descartar. O corredor pede
   * a fotografia quando a corrida arranca (`statusLineSnapshot`), não
   * quando o gatilho dispara.
   */
  private get statusLine(): StatusLineRunner {
    return (this.statusLineRunner ??= new StatusLineRunner(
      this.runtime.output,
      (line) => {
        this.statusLineText = line
        this.post({ type: "statusLine", text: line })
      },
      () => this.statusLineSnapshot(),
    ))
  }
  /** Valor conhecido mais recente da linha (para repô-la ao recriar a vista). */
  private statusLineText = ""
  /** Estilo de saída activo desta sessão (T70): `default` = "Padrão". */
  private get activeStyleID(): string {
    return this.sessionID
      ? styleIDForSession(this.context.workspaceState.get(OUTPUT_STYLE_BY_SESSION_KEY), this.sessionID)
      : DEFAULT_STYLE_ID
  }

  // ----- T50: copiar/exportar/marcadores -----
  /** Marcadores desta runtime, partilhados entre conversas (ver `ChatRuntime.bookmarks`). */
  private get bookmarks(): Bookmark[] {
    return this.runtime.bookmarks
  }
  private set bookmarks(next: Bookmark[]) {
    this.runtime.bookmarks = next
  }

  // ----- T69: reviewed marks + diff comments -----

  /**
   * Reviewed marks (T69): read FRESH from `workspaceState` every time —
   * the main runtime and the worktree runtimes share the same state, so
   * a per-runtime cache would let one overwrite the other's marks.
   * Callers that need the store for several files read it once (see
   * `uiChanges`) and pass it along; writes go straight back with
   * `update`, computed from the fresh read.
   */
  private reviewedStore(): ReturnType<typeof cleanReviewedStore> {
    return cleanReviewedStore(this.context.workspaceState.get(REVIEWED_KEY))
  }

  /** Is `change` reviewed in this session, against an already-read store? */
  private reviewedFor(change: FileChange, store: ReturnType<typeof cleanReviewedStore> = this.reviewedStore()): boolean {
    return isFileReviewed(store, this.sessionID, change, process.platform)
  }

  /** Host of this conversation for the shared diff-comments manager (T69). */
  private diffCommentHostInstance: DiffCommentHost | undefined

  private diffCommentHost(): DiffCommentHost {
    // One stable host per conversation (identity matters to the manager
    // when it remembers which conversation opened a diff).
    this.diffCommentHostInstance ??= {
      conversationID: this.id,
      sessionID: () => this.sessionID,
      isVisibleChange: (file) => this.changes.isVisible(file),
      displayFile: (file) => this.changes.find(file)?.file ?? file,
      postCount: (count) => this.post({ type: "diffComments", count }),
      send: () => this.sendDiffComments(),
      disposed: () => this.disposed,
    }
    return this.diffCommentHostInstance
  }

  /** Registers this conversation's diff-comment host with the shared manager (T69). */
  registerDiffCommentHost(): void {
    this.runtime.diffComments.registerHost(this.diffCommentHost())
  }

  /** Test snapshot (T69): `{files: [{file, reviewed, isTest}], comments: [{file, line, text}]}`. */
  testChangesView(): {
    files: { file: string; reviewed: boolean; isTest: boolean }[]
    comments: { file: string; line: number; text: string }[]
  } {
    const store = this.reviewedStore()
    const files = this.changes.visible().map((c) => ({
      file: c.file,
      reviewed: this.reviewedFor(c, store),
      isTest: isTestFile(c.file),
    }))
    return { files, comments: this.runtime.diffComments.testComments(this.id) }
  }

  /** Test support (T69): creates a diff comment as the UI would (same path after the reply). */
  async testAddDiffComment(args: { file?: unknown; line?: unknown; text?: unknown }): Promise<void> {
    const file = typeof args?.file === "string" ? args.file : ""
    const text = typeof args?.text === "string" ? args.text : ""
    const line = typeof args?.line === "number" && Number.isFinite(args.line) ? Math.floor(args.line) : 0
    if (!file.trim() || !text.trim() || line < 1) {
      throw new Error('opencodeChat._test.addDiffComment quer {file, line, text} válidos.')
    }
    const change = this.changes.visible().find((c) => fileChangeKey(c.file) === fileChangeKey(file)) ?? this.changes.find(file)
    if (!change || !this.changes.isVisible(change.file)) {
      throw new Error(`Alteração não encontrada nesta sessão: ${file}`)
    }
    const target = this.resolveChangeUri(change.file)
    if (!target) throw new Error(`Não foi possível resolver o ficheiro: ${file}`)
    // Open the diff exactly as the UI does (fires the before-change and
    // notes the opened diff with the manager) — never a copy of it.
    await this.viewFileDiff(change.file)
    await this.runtime.diffComments.addCommentFromText(
      this.id,
      target,
      new vscode.Range(line - 1, 0, line - 1, 0),
      text,
    )
  }

  // ----- T52: agentes configurados -----

  /** Agente predefinido da definição (`opencodeChat.defaultAgent`, texto livre desde o T52). */
  private defaultAgentValue(): AgentName {
    return defaultAgentName(vscode.workspace.getConfiguration("opencodeChat").get("defaultAgent"))
  }

  /**
   * Agente activo desta conversa (T52): o guardado por conversa em
   * `workspaceState` quando ainda é um primário conhecido, senão a cascata
   * de `resolveActiveAgent` (predefinido -> `build` -> primeiro primário).
   * O modo `plan` continua a mandar no envio (`effectiveAgentForSend`):
   * este valor é o agente escolhido fora do Plan.
   */
  private activeAgent(): AgentName {
    const saved = savedAgentForConversation(
      this.context.workspaceState.get(AGENT_BY_CONVERSATION_KEY),
      this.id,
    )
    return resolveActiveAgent({
      saved,
      defaultAgent: this.defaultAgentValue(),
      primary: this.agentsList?.primary ?? [],
    })
  }

  // ----- T65: modo automático + regras de permissão -----

  /**
   * Últimas mensagens digitadas pelo utilizador NESTA sessão (só texto
   * digitado, para o classificador; revisão C1): limpa-se a cada troca
   * de sessão (mensagens de outra sessão nunca são a intenção deste
   * pedido) — a primeira mensagem digitada da sessão nova volta a
   * enchê-lo. Textos sintéticos (hooks, comandos, resumos) nunca
   * entram: a decisão é a pura `isTypedUserText` em `core/autoMode.ts`.
   */
  private recentUserTexts: string[] = []

  /** Modelo do classificador (T65): `opencodeChat.autoMode.model` quando não vazio, senão o modelo da conversa. */
  private autoModeModelLabel(): string {
    const configured = vscode.workspace.getConfiguration("opencodeChat.autoMode").get<string>("model", "")
    const clean = typeof configured === "string" ? configured.trim() : ""
    if (clean !== "") return clean
    return this.activeModelID ?? this.modelOptions()[0].modelID
  }

  /**
   * Versão do classificador em curso por conversa (T65): bumpa a cada
   * entrada/saída do modo `auto`, a cada Parar e a cada troca de sessão,
   * para uma resposta tardia nunca aprovar um pedido já descartado.
   */
  private autoGeneration = 0

  /** Guarda o agente escolhido desta conversa e confirma-o ao webview. */
  private persistAgent(agent: AgentName): void {
    const current = this.context.workspaceState.get<Record<string, unknown>>(AGENT_BY_CONVERSATION_KEY)
    const next: Record<string, unknown> =
      current && typeof current === "object" && !Array.isArray(current) ? { ...current } : {}
    next[this.id] = agent
    void this.context.workspaceState.update(AGENT_BY_CONVERSATION_KEY, next)
  }

  // ----- T70: estilo de saída -----

  /**
   * Rótulo pt-PT do estilo: o nome da lista dada (ou de uma lista fresca nos
   * incorporados), senão o nome do ficheiro sem `.md` para personalizados;
   * "Padrão" no default. Nunca o id cru (`custom:formal.md`).
   */
  private outputStyleLabel(styleID: string, styles?: readonly OutputStyleInfo[]): string {
    if (isDefaultStyleID(styleID)) return "Padrão"
    const found = styles?.find((s) => s.id === styleID)
    if (found) return found.name
    const builtin = allOutputStyles([]).find((s) => s.id === styleID)
    if (builtin) return builtin.name
    const fileName = isCustomStyleID(styleID) ? styleID.slice("custom:".length) : undefined
    if (fileName) return fileName.replace(/\.md$/i, "") || fileName
    return styleID
  }

  /**
   * Confirma o estilo activo ao webview (pílula do compositor). Sem `styles`
   * (arranque, troca de sessão, guardar ficheiro) o nome de um personalizado
   * resolve-se do ficheiro; uma resposta tardia de outra sessão é deitada
   * fora (a sessão activa mudou entretanto).
   */
  private postOutputStyle(styles?: readonly OutputStyleInfo[]): void {
    const sidAtStart = this.sessionID
    const styleID = this.activeStyleID
    if (styles) {
      this.post({ type: "outputStyleChanged", styleID, label: this.outputStyleLabel(styleID, styles) })
      return
    }
    if (isDefaultStyleID(styleID) || !sidAtStart) {
      this.post({ type: "outputStyleChanged", styleID, label: this.outputStyleLabel(styleID) })
      return
    }
    if (isCustomStyleID(styleID)) {
      // Nome do ficheiro já (fallback sem lista); a resposta da leitura
      // confirma o nome do frontmatter quando chegar — só se a sessão for
      // ainda a activa.
      this.post({ type: "outputStyleChanged", styleID, label: this.outputStyleLabel(styleID) })
      void this.resolveCustomStyleLabel(sidAtStart, styleID)
      return
    }
    this.post({ type: "outputStyleChanged", styleID, label: this.outputStyleLabel(styleID) })
  }

  /** Lê o nome de um estilo personalizado e repõe a pílula (se a sessão ainda for a mesma). */
  private async resolveCustomStyleLabel(sid: string, styleID: string): Promise<void> {
    const folder = this.baseFolder()
    if (!folder) return
    const file: CustomStyleFile | undefined = await readCustomStyleByID(
      folder.uri.fsPath,
      this.validationFolders(),
      styleID,
    )
    if (this.disposed || this.sessionID !== sid || this.activeStyleID !== styleID) return
    if (!file) return
    this.post({ type: "outputStyleChanged", styleID, label: file.name })
  }

  /**
   * Guarda o estilo de `sid` (o "Padrão" apaga a entrada) via a função pura
   * `styleMapWithStyle`. Sem sessão não há onde guardar: devolve `false`.
   */
  private persistOutputStyle(styleID: string, sid: string | undefined = this.sessionID): boolean {
    if (!sid) return false
    const next = styleMapWithStyle(
      this.context.workspaceState.get(OUTPUT_STYLE_BY_SESSION_KEY),
      sid,
      styleID,
    )
    void this.context.workspaceState.update(OUTPUT_STYLE_BY_SESSION_KEY, next)
    return true
  }

  /**
   * T70: um fork herda o estilo da sessão de origem
   * (`styleMapCopiedToFork`); apagar uma sessão limpa a sua entrada
   * (`styleMapWithoutSession`).
   */
  private copyOutputStyleToFork(fromSessionID: string, toSessionID: string): void {
    const next = styleMapCopiedToFork(
      this.context.workspaceState.get(OUTPUT_STYLE_BY_SESSION_KEY),
      fromSessionID,
      toSessionID,
    )
    void this.context.workspaceState.update(OUTPUT_STYLE_BY_SESSION_KEY, next)
  }

  /** Limpa a entrada de estilo de uma sessão apagada (T70). */
  private forgetOutputStyle(sessionID: string): void {
    const next = styleMapWithoutSession(
      this.context.workspaceState.get(OUTPUT_STYLE_BY_SESSION_KEY),
      sessionID,
    )
    void this.context.workspaceState.update(OUTPUT_STYLE_BY_SESSION_KEY, next)
  }

  /**
   * Instruções `system` do estilo de `sid` (T70): texto dos incorporados ou
   * o corpo do ficheiro personalizado (lido agora, para uma edição valer
   * já). `undefined` no "Padrão" (nunca uma string vazia) e quando o
   * ficheiro do estilo desapareceu — nesse caso cai para o "Padrão" com um
   * aviso pt-PT no chat e o prompt vai na mesma. A sessão viaja por
   * argumento: quem chama pode estar a entregar para outra sessão, e o
   * `this.sessionID` entretanto mudado não pode trocar o estilo a meio.
   */
  private async styleSystemInstruction(sid: string): Promise<string | undefined> {
    const styleID = styleIDForSession(
      this.context.workspaceState.get(OUTPUT_STYLE_BY_SESSION_KEY),
      sid,
    )
    if (isDefaultStyleID(styleID)) return undefined
    if (isCustomStyleID(styleID)) {
      const folder = this.baseFolder()
      if (!folder) return this.outputStyleGone(sid, styleID)
      const file = await readCustomStyleByID(
        folder.uri.fsPath,
        this.validationFolders(),
        styleID,
      )
      if (!file || !file.body) return this.outputStyleGone(sid, styleID)
      return file.body
    }
    const instruction = builtinStyleInstruction(styleID)
    if (!instruction) return this.outputStyleGone(sid, styleID)
    return instruction
  }

  /**
   * Estilo de `sid` sumido: volta essa sessão ao "Padrão" com aviso pt-PT e
   * sem `system`. A pílula só se repõe ao webview se a sessão ainda for a
   * activa (a troca de sessão entretanto não se desfaz).
   */
  private outputStyleGone(sid: string, styleID: string): undefined {
    this.persistOutputStyle(DEFAULT_STYLE_ID, sid)
    // A pílula só se repõe e o aviso só entra na conversa activa: o prompt
    // pode estar a entregar para outra sessão (fila drenada após a troca),
    // e um aviso nesta conversa seria só ruído.
    if (this.sessionID === sid) {
      this.postOutputStyle()
      this.post({
        type: "error",
        message: `O estilo de saída "${this.outputStyleLabel(styleID)}" já não existe. Voltou ao estilo Padrão.`,
      })
    }
    return undefined
  }

  /**
   * `/output-style` (T70): sem argumentos abre um QuickPick com o estilo
   * activo marcado; com argumento escolhe directamente (sem acentos nem
   * caixa). Cancelar não muda nada; nome desconhecido é um erro pt-PT.
   * A sessão é capturada ao entrar: se a sessão activa mudar durante a
   * leitura da lista ou do QuickPick, não se escreve em mais ninguém.
   */
  private async outputStyleSlash(args: string): Promise<void> {
    const sidAtStart = this.sessionID
    try {
      await this.ensureConnected()
    } catch (err) {
      this.post({ type: "error", message: errorMessage(err) })
      return
    }
    if (this.disposed) return
    const sid = this.sessionID ?? sidAtStart
    if (!sid) {
      this.post({ type: "error", message: "Sem sessão activa para mudar o estilo de saída." })
      return
    }
    const styles = await listOutputStyles(this.output, this.validationFolders())
    if (this.disposed || this.sessionID !== sid) return
    const active = styleIDForSession(
      this.context.workspaceState.get(OUTPUT_STYLE_BY_SESSION_KEY),
      sid,
    )
    const wanted = args.trim()
    if (wanted) {
      const found = findOutputStyle(styles, wanted)
      if (!found) {
        this.post({ type: "error", message: `Estilo de saída não encontrado: ${wanted}` })
        return
      }
      if (!this.persistOutputStyle(found.id, sid)) return
      if (this.sessionID === sid) this.postOutputStyle(styles)
      return
    }
    const pick = await vscode.window.showQuickPick(
      styles.map((s) => ({
        label: s.name,
        description: s.id === active ? "actual" : s.description || undefined,
        styleID: s.id,
      })),
      { title: "Estilo de saída", placeHolder: "Escolhe o estilo de saída" },
    )
    if (!pick) return
    if (this.disposed || this.sessionID !== sid) return
    if (!this.persistOutputStyle(pick.styleID, sid)) return
    if (this.sessionID === sid) this.postOutputStyle(styles)
  }

  /**
   * Lista de agentes para esta conversa (T52): lê `app.agents()` uma vez
   * por ligação (a promessa partilha-se entre pedidos seguidos); uma falha
   * limpa a cache, para a chamada seguinte poder repetir, e repõe a
   * fotografia anterior conhecida. Sem bridge, devolve o que houver.
   */
  private async loadAgentsList(): Promise<UiAgentsList> {
    const bridge = this.bridge
    if (!bridge?.listAgents) return this.agentsList ?? { agents: [], primary: [] }
    if (this.agentsList) return this.agentsList
    if (!this.agentsPromise) {
      this.agentsPromise = bridge
        .listAgents()
        .then((list) => {
          if (this.bridge === bridge) this.agentsList = list
          return list
        })
        .catch((err: unknown) => {
          this.output.appendLine(`[chat] listar agentes falhou: ${errorMessage(err)}`)
          return this.agentsList ?? { agents: [], primary: [] }
        })
        .finally(() => {
          this.agentsPromise = undefined
        })
    }
    return this.agentsPromise
  }

  /** Lista de agentes desta conversa, para a runtime avisar todas ao ligar. */
  async postAgentsList(): Promise<void> {
    const bridge = this.bridge
    if (!bridge) return
    try {
      const list = await this.loadAgentsList()
      if (this.bridge !== bridge || this.agentsList !== list) return
      // `agentsChanged` só aparece quando há lista conhecida; sem ela a
      // pílula fica com build/plan (a vista trata a lista vazia como tal).
      if (!this.agentsList) return
      this.post({ type: "agentsChanged", agents: list.primary, agent: this.activeAgent() })
    } catch (err) {
      this.output.appendLine(`[chat] listar agentes falhou: ${errorMessage(err)}`)
    }
  }

  /** A lista de agentes chegou/recarregou: repõe a pílula quando a vista já está pronta. */
  onAgentsLoaded(): void {
    if (!this.agentsList) return
    this.post({
      type: "agentsChanged",
      agents: this.agentsList.primary,
      agent: this.activeAgent(),
    })
  }

  /**
   * Agente efectivo de um envio (T52): o modo `plan` conta sempre como
   * agente `plan` (é um atalho para ele); fora dele manda o da conversa —
   * o que o webview enviou quando é um primário conhecido, senão o activo
   * resolvido. Usado pelo `send` e pelo `/tools`, onde o `agent` do input
   * ainda pode ser um nome antigo guardado na vista.
   */
  private effectiveAgentForSend(requested: unknown): AgentName {
    if (this.permissionMode === "plan") return "plan"
    const clean = normalizeAgentName(requested)
    if (clean && isKnownPrimaryAgent(clean, this.agentsList?.primary ?? [])) return clean
    return this.activeAgent()
  }

  /**
   * Escolha do agente na pílula (T52): valida contra os primários
   * conhecidos (carrega a lista primeiro quando faz falta), guarda por
   * conversa e confirma com `agentChanged`; escolher outro agente sai do
   * modo Plan (que volta a `ask`, como sair do Plan pelo Shift+Tab). Sem
   * nome (pílula clicada antes de a lista chegar), só repõe a lista actual.
   */
  private async setAgentFromWebview(agent: unknown): Promise<void> {
    const clean = normalizeAgentName(agent)
    if (!clean) {
      await this.postAgentsList()
      return
    }
    if (this.bridge && !this.agentsList) {
      try {
        await this.loadAgentsList()
      } catch {
        // sem lista: a validação cai para o nome utilizável
      }
    }
    if (!isKnownPrimaryAgent(clean, this.agentsList?.primary ?? [])) {
      this.post({ type: "error", message: `Agente não encontrado: ${clean}` })
      return
    }
    if (this.permissionMode === "plan" && clean !== "plan") {
      this.setPermissionMode("ask")
    }
    this.persistAgent(clean)
    this.post({ type: "agentsChanged", agents: this.agentsList?.primary ?? [], agent: clean })
    this.post({ type: "agentChanged", agent: clean })
  }

  constructor(runtime: ChatRuntime, id: string, options: ConversationOptions) {
    this.runtime = runtime
    this.id = id
    this.kind = options.kind
    this.focusHost = options.focus
    this.hostVisible = options.isVisible
    this.openSessionInEditorHost = options.openSessionInEditor
    this.hostFocused = options.onFocused
    this.isQuickChat = options.kind === "quick"
    this.desiredSessionID = options.initialSessionID
    this.context = runtime.context
    this.output = runtime.output
    // T69: register this conversation's diff-comment host (stable identity).
    this.registerDiffCommentHost()
    // Contexto implícito (T21): trocar de editor ou de selecção recalcula a
    // sugestão (a selecção substitui o ficheiro) e mudar a definição
    // `opencodeChat.implicitContext` liga/desliga-a já, sem reabrir a vista.
    // `refreshImplicitContext` só posta com a vista pronta; sem ela, guarda
    // a sugestão para o `ready` a repôr. Uma subscrição por conversa: cada
    // webview recebe a sua própria sugestão.
    this.implicitSubs = [
      vscode.window.onDidChangeActiveTextEditor(() => this.refreshImplicitContext()),
      vscode.window.onDidChangeTextEditorSelection(() => this.refreshImplicitContext()),
      // T60: "o utilizador mexeu no cursor" não se compara por posições —
      // uma edição que insere linhas acima desloca o cursor sem o
      // utilizador o mexer. Regista-se o movimento explícito (teclado,
      // rato ou comando) no documento-alvo de cada pedido inline em curso.
      vscode.window.onDidChangeTextEditorSelection((ev) => {
        if (
          ev.kind === vscode.TextEditorSelectionChangeKind.Keyboard ||
          ev.kind === vscode.TextEditorSelectionChangeKind.Mouse ||
          ev.kind === vscode.TextEditorSelectionChangeKind.Command
        ) {
          if (ev.textEditor.document.uri.scheme === "file") {
            this.inlineRequests.noteCursorMoved(
              ev.textEditor.document.uri.fsPath,
              ev.selections[0].active.line,
            )
          }
        }
      }),
      vscode.workspace.onDidChangeConfiguration((ev) => {
        if (ev.affectsConfiguration("opencodeChat.implicitContext")) {
          this.refreshImplicitContext(true)
        }
        // `opencodeChat.models` só filtra/ordena os modelos já descobertos
        // (T26): recalcula sem nova leitura dos providers e reenvia a lista.
        if (ev.affectsConfiguration("opencodeChat.models")) {
          this.onModelsConfigurationChanged()
        }
        // `opencodeChat.statusLine.command` (T70): a mudança aplica-se já,
        // sem recarregar — corrida nova com o comando actual, ou a linha
        // some quando fica vazio/não confiável (o corredor decide).
        if (ev.affectsConfiguration("opencodeChat.statusLine.command")) {
          this.requestStatusLine()
        }
      }),
      // Guardar um ficheiro de agente do projeto (T52): recarrega a lista
      // e oferece reiniciar o servidor (ver `onAgentFileSaved`).
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme === "file") void this.onAgentFileSaved(doc.uri)
      }),
      // Guardar um estilo personalizado (T70): só `<workspace>/.opencode/styles/*.md`
      // repõe a pílula (o corpo só se lê no envio); outro ficheiro — mesmo
      // numa pasta `styles` de CSS — não mexe em nada.
      vscode.workspace.onDidSaveTextDocument((doc) => {
        if (doc.uri.scheme !== "file") return
        const saved = doc.uri.fsPath
        const isStyleFile = this.validationFolders().some(
          (root) => path.dirname(saved) === path.join(root, ".opencode", "styles") && /\.md$/i.test(saved),
        )
        if (isStyleFile) this.postOutputStyle()
      }),
    ]
    // Barra de estado inicial (T26): desligado, com o primeiro modelo da lista
    // actual como activo até o webview confirmar o guardado com `selectModel`.
    // (Quem pinta é a runtime, pelo controlador principal — ver `emitStatusBar`.)
    this.activeModelID = this.modelOptions()[0].modelID
  }

  /** Fotografia para a barra de estado (T26): actividade e modelo desta conversa. */
  statusSnapshot(): StatusBarSnapshot {
    // T73: the real model behind the active alias joins the tooltip only.
    const active = this.activeModelID
    const behind = active ? this.runtime.aliasBehindFor(active) : undefined
    return {
      activity: this.serverActivity,
      modelID: this.activeModelID,
      ...(behind ? { aliasModel: behind } : {}),
    }
  }

  /** Foca o anfitrião desta conversa (a sidebar ou o separador dela). */
  async focusConversation(): Promise<void> {
    await this.focusHost?.()
    this.hostFocused?.()
  }

  /** Regista que o anfitrião desta conversa ganhou foco (T49). */
  noteFocused(): void {
    this.hostFocused?.()
  }

  /**
   * Liga um webview a esta conversa (T42): o anfitrião já pôs as opções e o
   * HTML (mesmo CSP/nonce/raízes para a vista e para os separadores); aqui
   * só se subscrevem as mensagens dele. Uma vista recriada substitui a
   * subscrição anterior, como no `resolveWebviewView` original.
   */
  attachWebview(webview: vscode.Webview): void {
    this.messageSub?.dispose()
    this.webview = webview
    this.webviewReady = false
    this.messageSub = webview.onDidReceiveMessage((msg: FromWebview) => {
      void this.onMessage(msg)
    })
  }

  /** Desliga o webview corrente (a vista fechou; a conversa continua na runtime). */
  detachWebview(webview?: vscode.Webview): void {
    if (this.webview === webview || webview === undefined) {
      this.webview = undefined
      this.webviewReady = false
    }
  }

  /** Posta no webview desta conversa a partir de fora (anúncios da runtime). */
  sendToWebview(msg: ToWebview): void {
    this.post(msg)
  }

  // ----- T71: dictation host -----
  /**
   * Presents this conversation to the dictation controller (`src/voice.ts`):
   * the text lands in this webview only (never in another conversation's),
   * focus returns here, and a disposed conversation is never posted to —
   * the controller then falls back to the clipboard instead of losing
   * the dictated words. `beside` tells the controller to open the
   * untitled dictation document beside an editor-tab chat.
   */
  private dictationHostInstance: DictationHost | undefined

  dictationHost(): DictationHost {
    // One stable host per conversation: the controller compares by
    // identity to tell "my dictation" from another conversation's.
    this.dictationHostInstance ??= {
      postToWebview: (msg) => {
        if (this.disposed || !this.webview || !this.webviewReady) return false
        this.post(msg as ToWebview)
        return true
      },
      focus: () => this.focusConversation(),
      isDisposed: () => this.disposed,
      beside: this.kind === "panel",
    }
    return this.dictationHostInstance
  }

  /**
   * Microphone button (T71): the webview says what it wants
   * (`recording` = the state the button shows); the shared controller
   * starts only on an explicit start and stops only on an explicit
   * stop (a stop with nothing active does nothing).
   */
  async toggleDictation(recording: boolean): Promise<void> {
    await this.runtime.dictation.toggle(this.dictationHost(), recording !== true)
  }

  /** `opencodeChat.toggleDictation` from the palette (T71): toggles (no button state). */
  async toggleDictationFromCommand(): Promise<void> {
    await this.runtime.dictation.toggle(this.dictationHost())
  }

  /** Dictation snapshot for the integration tests (T71). */
  testDictationState(): { recording: boolean; hasDocument: boolean; uri?: string; text?: string } {
    return this.runtime.dictation.testState()
  }

  /**
   * Navegação no transcript (T49): encaminha o pedido de um comando/keybinding
   * da extensão para o webview desta conversa, que resolve matches, destaque
   * e saltos localmente (`media/chat.js`). Conversa desligada ou sem vista
   * não posta nada — o `post` guarda em fila até à vista ficar pronta.
   */
  navigate(action: Extract<ToWebview, { type: "navigate" }>["action"]): void {
    if (this.disposed) return
    this.post({ type: "navigate", action })
  }

  /** Ids mostrados ao webview desta conversa, por ordem (só testes T42). */
  testRenderedMessageIDs(): string[] {
    return [...this.renderedIDs]
  }

  /**
   * Larga a sessão sem a apagar (T42, mover a conversa para um separador):
   * limpa o estado como uma troca para `undefined`, mas a propriedade no
   * registo já foi transferida para o destino — o `release` daqui é no-op
   * e a sessão guardada no `workspaceState` é substituída logo a seguir
   * pela sessão nova que a sidebar cria.
   */
  detachSessionForMove(): void {
    this.setSessionID(undefined)
    this.busy = false
  }

  /**
   * Cria já uma sessão nova sem passar pela resolução inicial (T42, mover
   * a conversa para um separador): a sidebar largou a sua e o `newSession`
   * normal ligaria primeiro a guardada — que agora é do separador — e
   * gastaria uma sessão vazia no servidor antes de criar a sua.
   */
  async newSessionFromScratch(): Promise<void> {
    const bridge = this.bridge
    if (!bridge) {
      await this.newSession()
      return
    }
    const sid = await bridge.createSession()
    if (this.bridge !== bridge || this.disposed) {
      if (this.isQuickChat) await bridge.deleteSession(sid).catch(() => undefined)
      return
    }
    await this.adoptSession(bridge, sid, false, undefined, "created")
  }

  /** Traz a sessão indicada para esta conversa depois de a apagar noutra (T42). */
  async replaceDeletedSession(): Promise<void> {
    const bridge = this.bridge
    if (this.disposed || !bridge) return
    try {
      const sid = await bridge.createSession()
      if (this.bridge !== bridge || this.disposed) {
        if (this.isQuickChat) await bridge.deleteSession(sid).catch(() => undefined)
        return
      }
      await this.adoptSession(bridge, sid, false, undefined, "created")
    } catch (err) {
      this.output.appendLine(`[chat] conversa substituta após apagar a sessão falhou: ${errorMessage(err)}`)
    }
  }
  // ---------- API pública para os comandos ----------

  async addChip(item: ChipWithPart): Promise<void> {
    this.chips.set(item.chip.id, item)
    this.postChips()
    // Um chip explícito igual ao sugerido suprime o contexto implícito (T21).
    this.refreshImplicitContext()
    await this.focusConversation()
  }

  /**
   * Chat inline (T22, `Ctrl+I`): envia a instrução da caixa com o contexto
   * já fotografado do editor (seleção ou ficheiro, `item`) pelo agente
   * `build` e o modelo predefinido, sem tocar nos chips do input do chat.
   * O contexto vai como part e como chip da bolha, para a conversa mostrar
   * com o que a instrução foi escrita. Com o agente ocupado (ou fila à
   * frente) entra na fila de T18 como qualquer envio manual — incluindo
   * retomar uma fila pausada; a espera do diff só nasce quando a mensagem
   * é mesmo entregue (`deliverPrompt`). No fim da volta, `resolveInlineDiff`
   * abre o ficheiro com o `viewFileDiff` do T20, sem duplicar essa lógica.
   * `candidates` são os caminhos do alvo (relativo do chip e absoluto do
   * editor) para casar com o `file` que o servidor devolver no diff.
   */
  async sendInlineChat(
    item: ChipWithPart,
    instruction: string,
    candidates: readonly string[],
    anchor?: InlineAnchor,
  ): Promise<void> {
    const request = prepareInlineChat(instruction, item.chip.kind === "selection")
    if (!request) return
    await this.sendPreparedPrompt(item, request.text, request.agent, candidates, "envio inline", anchor)
  }

  /**
   * Acção de código (T23, lâmpada do editor): "Corrigir com OpenCode" e
   * "Explicar com OpenCode" chegam já com texto e agente decididos pelo
   * núcleo (`buildFixPrompt`/`buildExplainPrompt` e `agentForCodeAction`
   * em `src/core/codeActions.ts`) e o contexto já fotografado
   * (`rangeToPart`/`fileToPart` em `src/context.ts`). O envio é o mesmo
   * do inline — modelo predefinido, fila de T18 se ocupado, retomar a
   * fila pausada, sem tocar nos chips do input — com duas diferenças:
   * ao fim foca a vista do chat, para a resposta (ou o erro) se ver sem
   * ir procurar a sidebar, e só com candidatos de caminho (o corrigir)
   * se regista a espera do diff do ficheiro de T22 — explicar não mexe
   * em ficheiros, não há diff para abrir. Texto vazio não envia nada.
   */
  async sendCodeAction(
    item: ChipWithPart,
    text: string,
    agent: AgentName,
    candidates: readonly string[] = [],
    anchor?: InlineAnchor,
  ): Promise<void> {
    const prepared = text.trim()
    if (!prepared) return
    await this.sendPreparedPrompt(item, prepared, agent, candidates, "ação de código", anchor)
    await this.focusConversation()
  }

  /**
   * Mensagem de commit (T25): cria uma sessão temporária só para isto,
   * manda o prompt já montado (`buildCommitPrompt` em `src/core/commit.ts`,
   * com o diff dentro) com o agente `plan` — que não tem ferramentas que
   * mexam em ficheiros — e o modelo configurado
   * (`opencodeChat.commitModel`), espera a resposta por polling ao
   * histórico (os eventos SSE da sessão temporária são filtrados pelo
   * `sessionID` em `onEvent`, como os de qualquer outra sessão que não a
   * activa), limpa-a (`cleanCommitMessage`) e devolve-a. A sessão é
   * apagada no fim, tenha a geração corrido bem ou falhado; uma falha a
   * apagar fica só no canal de saída, para não esconder a mensagem já
   * gerada. O chamador (o comando SCM em `src/extension.ts`) é quem lê o
   * diff do git e mete o resultado na caixa de input do repositório.
   */
  async generateCommitMessage(promptText: string, modelID: string): Promise<string> {
    const raw = await this.runTempSession(promptText, modelID, "Mensagem de commit", undefined)
    const cleaned = cleanCommitMessage(raw)
    if (cleaned === "") throw new Error("O modelo não devolveu uma mensagem de commit.")
    return cleaned
  }

  /**
   * Comando para o terminal (T60): a mesma sessão temporária do commit —
   * agente `plan`, modelo activo do chat (e a sua variante guardada),
   * apagada no fim; cancelar aborta a espera e apaga a sessão. O prompt já
   * diz para não usar ferramentas, por isso não há permissões para ver.
   */
  async generateTerminalCommand(promptText: string, signal?: AbortSignal): Promise<string> {
    const modelID = this.activeModelID ?? this.modelOptions()[0].modelID
    return this.runTempSession(promptText, modelID, "Comando do terminal", signal)
  }

  /**
   * Sessão temporária partilhada (T25/T60): cria uma sessão só para este
   * prompt (agente `plan`, o modelo dado e a sua variante guardada),
   * espera a resposta de texto e apaga a sessão no fim, tenha corrido bem
   * ou falhado — uma falha a apagar fica só no canal de saída. Usa polling
   * ao histórico (os eventos SSE são filtrados por `sessionID` em
   * `onEvent`, por isso a sessão temporária nunca aparece no chat nem pede
   * permissões visíveis). `signal` aborta a espera quando o chamador cancela.
   */
  private async runTempSession(
    promptText: string,
    modelID: string,
    title: string,
    signal?: AbortSignal,
  ): Promise<string> {
    await this.ensureConnected()
    const bridge = this.bridge
    if (!bridge) throw new Error("Sem ligação ao servidor OpenCode.")
    const parsed = this.parseModel(modelID.trim() || this.modelOptions()[0].modelID)
    // Esforço guardado desse modelo (T41): este prompt também o leva.
    const variant = this.variantForModel(`${parsed.providerID}/${parsed.modelID}`)
    let tempID: string | undefined
    let cancelled = false
    let onAbort: (() => void) | undefined
    try {
      tempID = await bridge.createSession(title)
      this.runtime.tempSessionIDs.add(tempID)
      // Cancelar trabalhava só na espera: a volta tinha de parar no servidor
      // mesmo com o prompt/getStatus ainda pendentes.
      if (signal) {
        onAbort = () => {
          void bridge.abort(tempID as string).catch(() => undefined)
        }
        signal.addEventListener("abort", onAbort, { once: true })
      }
      if (signal?.aborted) throw tempCancelledError()
      await bridge.prompt(tempID, {
        parts: [{ type: "text", text: promptText }],
        providerID: parsed.providerID,
        modelID: parsed.modelID,
        agent: "plan",
        ...(variant ? { variant } : {}),
      })
      return await this.waitForCommitText(bridge, tempID, signal)
    } catch (err) {
      cancelled = isTempCancelledError(err) || signal?.aborted === true
      throw err
    } finally {
      if (signal && onAbort) signal.removeEventListener("abort", onAbort)
      if (tempID) {
        this.runtime.tempSessionIDs.delete(tempID)
        // Cancelar pára a volta no servidor ANTES de apagar a sessão.
        if (cancelled || signal?.aborted) {
          await bridge.abort(tempID).catch(() => undefined)
        }
        try {
          await bridge.deleteSession(tempID)
        } catch (err) {
          this.output.appendLine(
            `[chat] apagar a sessão temporária "${title}" falhou: ${errorMessage(err)}`,
          )
        }
      }
    }
  }

  /**
   * Espera até a sessão temporária do commit (T25) ter uma resposta de
   * texto final: `idle` com texto do assistente no histórico. O `idle`
   * logo a seguir ao envio ainda não vale (a geração pode nem ter
   * arrancado): sem texto, só se desiste depois de se ter visto a sessão
   * ocupada (a volta acabou vazia ou com erro) ou passados 15 s sem sinal
   * dela — e ainda assim com três leituras seguidas vazias. Timeout de
   * 180 s como o e2e.
   */
  private async waitForCommitText(
    bridge: IOpencodeBridge,
    tempID: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const started = Date.now()
    let seenBusy = false
    let emptyIdlePolls = 0
    while (Date.now() - started < COMMIT_TIMEOUT_MS) {
      if (signal?.aborted) throw tempCancelledError()
      const status = await bridge.getStatus(tempID)
      if (status === "busy") {
        seenBusy = true
        emptyIdlePolls = 0
      } else {
        const text = assistantTextFromHistory(await bridge.history(tempID))
        if (text.trim() !== "") return text
        if (seenBusy || Date.now() - started > 15_000) {
          emptyIdlePolls++
          if (emptyIdlePolls >= 3) {
            throw new Error(
              "A sessão temporária terminou sem resposta do modelo. Vê o canal de saída do OpenCode.",
            )
          }
        }
      }
      await sleep(1000)
    }
    throw new Error("A geração da mensagem de commit demorou demais (180 s).")
  }

  /**
   * Só para os testes de integração (T30): liga (arrancando o servidor, se
   * for preciso) e diz se ele ficou de pé, com a sessão activa. Sem ligação
   * o `connect` engole o erro e só o posta — aqui lança-se, para o teste
   * falhar com a causa visível em vez de passar à frente sem servidor.
   * Só é chamado pelo comando interno de teste do arranque do servidor,
   * que só existe no bundle de integração (`__OPENCODE_TEST__` + `OPENCODE_CHAT_TEST=1`, ver `src/extension.ts`).
   */
  async testEnsureConnected(): Promise<TestServerResult> {
    await this.ensureConnected()
    const sid = this.sessionID
    if (!this.bridge || !sid) {
      throw new Error("Sem ligação ao servidor OpenCode (ver o canal de saída do OpenCode).")
    }
    return { running: this.server.running, sessionID: sid }
  }

  /** Estado da conversa para a suite de integração: fila, chips, modo, plano, estilo e histórico. */
  async testState(): Promise<{
    busy: boolean
    paused: boolean
    queue: string[]
    chips: { label: string; kind: string; parts: number }[]
    mode: PermissionMode
    plan?: string
    terminals: string[][]
    history: { role: string; text: string }[]
    permissions: { id: string; type: string; patterns: string[] }[]
    /** Regras já anexadas nesta sessão (T66), por ficheiro. */
    rulesSent: string[]
    sessionID?: string
    side?: UiSideQuestion
    sideForkID?: string
    tasks: { kind: string; title: string; sessionID?: string }[]
    sessions: { id: string; title: string }[]
    finishNotice?: string
    outputStyle: string
    statusLine: string
    /** Dictation snapshot (T71): recording? document left behind? */
    dictation: { recording: boolean; hasDocument: boolean; uri?: string; text?: string }
  }> {
    // Antes dos pedidos ao servidor: lido depois, um fim de volta a meio dava
    // `busy: false` com um histórico ainda sem a resposta.
    const busy = this.busy
    const queue = this.messageQueue.list().map((m) => m.id)
    const history = this.bridge && this.sessionID ? await this.bridge.history(this.sessionID) : []
    const sid = this.sessionID
    const sessions = this.bridge ? await this.bridge.listSessions() : []
    return {
      ...(this.sessionID ? { sessionID: this.sessionID } : {}),
      ...(this.lastSideCard ? { side: this.lastSideCard } : {}),
      ...(this.sideQuestions.forkSessionID ? { sideForkID: this.sideQuestions.forkSessionID } : {}),
      tasks: this.runningTaskList.map((t) => ({ kind: t.kind, title: t.title, ...(t.sessionID ? { sessionID: t.sessionID } : {}) })),
      sessions: sessions.map((x) => ({ id: x.id, title: x.title })),
      ...(this.lastFinishNotice ? { finishNotice: this.lastFinishNotice } : {}),
      busy,
      paused: this.messageQueue.paused,
      queue,
      chips: [...this.chips.values()].map((c) => ({
        label: c.chip.label,
        kind: c.chip.kind,
        parts: 1 + (c.extraParts?.length ?? 0),
      })),
      mode: this.permissionMode,
      ...(this.planReviewState ? { plan: this.planReviewState.messageID } : {}),
      terminals: vscode.window.terminals.map((t) => this.terminalOutputLines(t)),
      history: history.map((m) => ({ role: m.role, text: JSON.stringify(m) })),
      // Pendentes da sessão activa (T62): a suite de integração precisa de
      // as ver sem depender do webview.
      permissions: sid
        ? this.pending.forSession(sid).map((r) => ({
            id: r.id,
            type: r.type,
            patterns: [...(r.patterns ?? [])],
          }))
        : [],
      rulesSent: this.sessionID ? this.ruleTracker.sentFiles(this.sessionID) : [],
      outputStyle: this.activeStyleID,
      statusLine: this.statusLineText,
      dictation: this.runtime.dictation.testState(),
    }
  }

  /**
   * Só para os testes de integração (T30): envia um prompt pela mesma
   * entrega do chat (`deliverPrompt` → `bridge.prompt`, com a bolha e o
   * `busy` habituais, só sem chips nem fila) e espera pela resposta como o
   * turno de commit: `idle` com texto do assistente no histórico. Devolve
   * as parts finais desse turno lidas do histórico convertido pela bridge
   * (as das mensagens do assistente depois da marca de antes do envio) e o
   * texto das parts `text`. Timeout de 180 s; sessão que acaba ocupada e
   * volta sem texto (ou 15 s sem sinal de ocupada, com três leituras
   * vazias) falha já, sem esperar o timeout todo. Só é chamado pelo
   * comando interno de teste do envio de prompt, que só existe no
   * bundle de integração (`__OPENCODE_TEST__` + `OPENCODE_CHAT_TEST=1`, ver `src/extension.ts`).
   */
  async testSendPrompt(
    text: string,
    modelID: string,
    agent: AgentName = "build",
  ): Promise<TestPromptResult> {
    await this.ensureConnected()
    const bridge = this.bridge
    const sid = this.sessionID
    if (!bridge || !sid) {
      throw new Error("Sem ligação ao servidor OpenCode (ver o canal de saída do OpenCode).")
    }
    const before = await bridge.history(sid)
    let baselineAssistants = 0
    for (const h of before) {
      if (h.role === "assistant") baselineAssistants++
    }
    const entry: QueuedSend = {
      id: randomUUID(),
      sessionID: sid,
      text,
      modelID,
      agent,
      // Prompt de teste interno (C1): nunca é intenção digitada.
      synthetic: true,
      chips: [],
      parts: [{ type: "text", text }],
    }
    await this.deliverPrompt(bridge, sid, entry)
    const started = Date.now()
    let seenBusy = false
    let emptyIdlePolls = 0
    while (Date.now() - started < TEST_PROMPT_TIMEOUT_MS) {
      const status = await bridge.getStatus(sid)
      if (status === "busy") {
        seenBusy = true
        emptyIdlePolls = 0
      } else {
        const hist = await bridge.history(sid)
        const parts: UiPart[] = []
        let assistantsSeen = 0
        for (const h of hist) {
          if (h.role !== "assistant") continue
          if (assistantsSeen++ < baselineAssistants) continue
          parts.push(...h.parts)
        }
        const answerText = parts
          .flatMap((p) => (p.type === "text" ? [p.text] : []))
          .join("")
        if (answerText.trim() !== "") {
          return { sessionID: sid, text: answerText, parts, serverRunning: this.server.running }
        }
        if (seenBusy || Date.now() - started > 15_000) {
          emptyIdlePolls++
          if (emptyIdlePolls >= 3) {
            throw new Error(
              "O servidor terminou o turno sem texto do assistente. Vê o canal de saída do OpenCode.",
            )
          }
        }
      }
      await sleep(1000)
    }
    throw new Error("A resposta do servidor demorou demais (180 s).")
  }

  /**
   * Só para os testes de integração (T38): devolve a fotografia actual
   * das decorações e das CodeLens de um ficheiro (caminho absoluto ou
   * relativo à primeira pasta do workspace; sem caminho, o ficheiro do
   * editor activo), recalculada no texto do momento — é o que permite à
   * suite confirmar, depois de um edit real do Ember, que as faixas e
   * as CodeLens apareceram sem depender de eventos assíncronos. Só é
   * chamado pelo comando interno de teste, que só existe no bundle de
   * integração (`__OPENCODE_TEST__` + `OPENCODE_CHAT_TEST=1`).
   */
  async testEditorChanges(file?: string): Promise<EditorChangeSnapshot> {
    let uri: vscode.Uri | undefined
    if (file && file.trim() !== "") {
      const folders = vscode.workspace.workspaceFolders
      const folder = folders?.[0]
      uri = path.isAbsolute(file)
        ? vscode.Uri.file(file)
        : folder
          ? vscode.Uri.joinPath(folder.uri, file)
          : undefined
      if (!uri) throw new Error("Abre uma pasta primeiro.")
      const inside =
        !!folders &&
        folders.length > 0 &&
        isInsideFolders(
          uri.fsPath,
          folders.map((f) => f.uri.fsPath),
          process.platform,
          realPathResolver,
        )
      if (!inside) throw new Error("Caminho fora do projeto.")
    } else {
      const editor = vscode.window.activeTextEditor
      if (!editor || editor.document.uri.scheme !== "file") {
        throw new Error("Abre um ficheiro no editor primeiro.")
      }
      uri = editor.document.uri
    }
    return this.editorChanges.snapshotForUri(uri)
  }

  /** `opencodeChat.nextChange` (T38): salta para a próxima alteração do editor activo. */
  async nextEditorChange(): Promise<void> {
    await this.editorChanges.moveToChange(1)
  }

  /** `opencodeChat.previousChange` (T38): salta para a alteração anterior do editor activo. */
  async previousEditorChange(): Promise<void> {
    await this.editorChanges.moveToChange(-1)
  }

  /**
   * Envio partilhado do inline (T22) e das acções de código (T23): texto
   * e agente já preparados por quem chama, contexto `item` já
   * fotografado. Com candidatos de caminho a entrega regista a espera
   * do diff do ficheiro-alvo (`deliverPrompt`); sem eles, não há espera
   * nenhuma. Falha ao ligar/entregar só fica registada no canal de
   * saída e mostrada no chat — quem chama não precisa de a apanhar.
   */
  private async sendPreparedPrompt(
    item: ChipWithPart,
    text: string,
    agent: AgentName,
    candidates: readonly string[],
    logContext: string,
    anchor?: InlineAnchor,
  ): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) throw new Error("Sem ligação ao servidor OpenCode.")
      const preparedModelID = this.modelOptions()[0].modelID
      const preparedVariant = this.variantForModel(preparedModelID)
      const entry: QueuedSend = {
        id: randomUUID(),
        sessionID: sid,
        text,
        modelID: preparedModelID,
        agent,
        ...(preparedVariant ? { variant: preparedVariant } : {}),
        // Inline/código (C1): o texto é preparado pela extensão (a
        // instrução digitada no Ctrl+I vai dentro de um template com o
        // contexto do editor) — não é texto digitado tal qual, por isso
        // nunca entra no contexto do classificador.
        synthetic: true,
        chips: [item.chip],
        parts: [item.part, { type: "text", text }],
        // O rótulo da seleção traz `#L10-20`: para o casamento com o diff
        // fica só o caminho (`parseFileRef`); o absoluto não tem sufixo.
        // Sem candidatos (explicar, T23) não há espera do diff de T22.
        ...(candidates.length > 0
          ? { inlineFileCandidates: candidates.map((c) => parseFileRef(c).path) }
          : {}),
        ...(anchor ? { inlineAnchor: anchor } : {}),
      }
      // Enviar à mão retoma a fila pausada, como no `send` (T18).
      if (this.messageQueue.paused) this.messageQueue.resume()
      if (shouldQueueMessage(this.busy, this.messageQueue.size)) {
        if (this.messageQueue.enqueue(entry)) {
          this.postQueue()
          void this.drainQueue()
        }
        return
      }
      await this.deliverPrompt(bridge, sid, entry)
      // Mensagem nova depois de um revert: o "Refazer" deixa de fazer sentido.
      this.post({ type: "redoAvailable", available: false })
    } catch (err) {
      this.output.appendLine(`[chat] ${logContext} falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: errorMessage(err) })
      this.post({ type: "status", state: "error", message: errorMessage(err) })
    }
  }

  async newSession(): Promise<void> {
    await this.ensureConnected()
    const bridge = this.bridge
    if (!bridge) return
    const old = this.sessionID
    if (this.busy && old) {
      try {
        await bridge.abort(old)
      } catch (err) {
        this.output.appendLine(`[chat] abort falhou: ${errorMessage(err)}`)
      }
    }
    const sid = await bridge.createSession()
    if (this.bridge !== bridge || this.disposed) {
      if (this.isQuickChat) await bridge.deleteSession(sid).catch(() => undefined)
      return
    }
    this.setSessionID(sid)
    // Quick chat (T60): sessão nascida aqui é própria (apagável ao fechar).
    this.noteQuickCreatedSession(sid)
    this.busy = false
    this.setServerActivity("ready")
    this.post({ type: "sessionReset", sessionID: sid })
    this.post({ type: "status", state: "ready" })
  }

  /**
   * QuickPick de sessões (comando "Sessões" e botão homónimo): Enter retoma a
   * sessão escolhida. Organizado (T57) com separadores Fixadas/Recentes e o
   * item "Mostrar arquivadas (N)"; cada item tem botões de fixar/desfixar,
   * arquivar/desarquivar, mudar o nome e apagar (este com confirmação).
   * A pesquisa é o filtro incorporado do QuickPick (por título e data).
   */
  async showSessions(): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      if (!bridge) throw new Error("Sem ligação ao servidor OpenCode.")
      // T59: forks de pergunta lateral não são sessões do utilizador.
      // T65: sessões de classificador também ficam fora da lista.
      const sessions = withoutClassifierSessions(withoutSideQuestionSessions(await bridge.listSessions()))
      if (this.bridge !== bridge) return
      if (sessions.length === 0) {
        void vscode.window.showInformationMessage("Não há sessões para mostrar.")
        return
      }
      // Limpeza dos metadados de sessões já apagadas no servidor (T57).
      const existing = new Set(sessions.map((s) => s.id))
      const keptMeta = pruneSessionMeta(this.runtime.sessionMeta, existing)
      if (JSON.stringify(keptMeta) !== JSON.stringify(this.runtime.sessionMeta)) {
        this.runtime.persistSessionMeta(keptMeta)
      }
      const organized = mergeSessionMeta(sessions, this.runtime.sessionMeta)
      type SessionPickItem = vscode.QuickPickItem & { sessionID: string; showArchivedItem?: boolean }
      type SessionRowItem = vscode.QuickPickItem & { sessionID: string }
      const pinButton: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon("pin"),
        tooltip: "Fixar sessão",
      }
      const unpinButton: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon("pin-filled"),
        tooltip: "Desafixar sessão",
      }
      const archiveButton: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon("archive"),
        tooltip: "Arquivar sessão",
      }
      const unarchiveButton: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon("unarchive"),
        tooltip: "Desarquivar sessão",
      }
      const renameButton: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon("pencil"),
        tooltip: "Mudar o nome da sessão",
      }
      const deleteButton: vscode.QuickInputButton = {
        iconPath: new vscode.ThemeIcon("trash"),
        tooltip: "Apagar sessão",
      }
      const byID = new Map<string, OrganizedSession>(organized.map((s) => [s.id, s]))
      const buildItems = (showArchived: boolean): SessionPickItem[] => {
        const rows = sessionPickRows(organized, {
          activeSessionID: this.sessionID,
          showArchived,
        })
        const items: SessionPickItem[] = []
        for (const row of rows) {
          if (row.kind === "separator") {
            items.push({
              label: row.label,
              kind: vscode.QuickPickItemKind.Separator,
              sessionID: "",
            })
            continue
          }
          if (row.sessionID === "") {
            items.push({
              label: row.label,
              description: row.description,
              sessionID: "",
              showArchivedItem: true,
            })
            continue
          }
          const s = byID.get(row.sessionID)
          const buttons: vscode.QuickInputButton[] = []
          if (s && !s.archived) buttons.push(s.pinned ? unpinButton : pinButton)
          if (s) buttons.push(s.archived ? unarchiveButton : archiveButton)
          buttons.push(renameButton, deleteButton)
          items.push({
            label: row.label,
            description: row.description,
            detail: row.detail,
            sessionID: row.sessionID,
            buttons,
          })
        }
        return items
      }
      const picker = vscode.window.createQuickPick<SessionPickItem>()
      picker.title = "Sessões"
      picker.placeholder = "Escolhe uma sessão para retomar; procura pelo nome ou usa os ícones para fixar/arquivar/renomear/apagar"
      picker.matchOnDescription = true
      picker.items = buildItems(false)
      picker.onDidAccept(() => {
        const selected = picker.selectedItems[0]
        if (!selected) return
        if (selected.showArchivedItem) {
          picker.items = buildItems(true)
          return
        }
        picker.hide()
        if (selected.sessionID) void this.switchSession(selected.sessionID)
      })
      picker.onDidTriggerItemButton((ev) => {
        const item = ev.item as SessionRowItem
        const tooltip = ev.button.tooltip
        if (tooltip === pinButton.tooltip || tooltip === unpinButton.tooltip) {
          picker.hide()
          const s = byID.get(item.sessionID)
          this.runtime.setSessionMeta(item.sessionID, { pinned: !(s?.pinned ?? false) })
          void vscode.window.showInformationMessage(
            s?.pinned ? "Sessão desafixada." : "Sessão fixada.",
          )
          return
        }
        if (tooltip === archiveButton.tooltip || tooltip === unarchiveButton.tooltip) {
          picker.hide()
          const s = byID.get(item.sessionID)
          this.runtime.setSessionMeta(item.sessionID, { archived: !(s?.archived ?? false) })
          void vscode.window.showInformationMessage(
            s?.archived ? "Sessão desarquivada." : "Sessão arquivada.",
          )
          return
        }
        if (tooltip === renameButton.tooltip) {
          picker.hide()
          void (async () => {
            const entered = await vscode.window.showInputBox({
              prompt: "Novo nome da sessão",
              value: item.label,
              validateInput: (value) =>
                cleanRenameTitle(value) ? undefined : "Indica um nome para a sessão.",
            })
            if (entered === undefined) return
            await this.renameSession(item.sessionID, entered)
          })()
          return
        }
        if (tooltip !== deleteButton.tooltip) return
        picker.hide()
        void this.deleteSession(item.sessionID, item.label).then((deleted) => {
          if (deleted) void vscode.window.showInformationMessage("Sessão apagada.")
        })
      })
      picker.onDidHide(() => picker.dispose())
      picker.show()
    } catch (err) {
      this.reportError(err, "listar sessões falhou")
    }
  }

  /** Retoma outra sessão: valida-a no servidor, repõe o histórico e guarda-a como activa. */
  async switchSession(sessionID: string): Promise<void> {
    try {
      if (sessionID === this.sessionID && this.bridge) {
        await this.focusConversation()
        return
      }
      await this.ensureConnected()
      const bridge = this.bridge
      const current = this.sessionID
      if (!bridge) throw new Error("Sem ligação ao servidor OpenCode.")
      // Como em newSession: sair de uma sessão ocupada pára-a, para não ficar
      // a correr invisível (com pedidos de permissão sem ninguém para responder).
      if (current && this.busy) {
        try {
          await bridge.abort(current)
        } catch (err) {
          this.output.appendLine(`[chat] abort falhou: ${errorMessage(err)}`)
        }
      }
      const summary = await bridge.switchSession(sessionID)
      if (this.bridge !== bridge) return
      if (summary.title) this.sessionTitle = summary.title
      const owner = this.runtime.registry.ownerOf(sessionID)
      if (owner !== undefined && owner !== this.id) {
        this.post({
          type: "error",
          message: "Esta sessão já está aberta noutra conversa (sidebar ou separador).",
        })
        return
      }
      this.setSessionID(sessionID)
      this.busy = false
      this.post({ type: "sessionReset", sessionID })
      this.postBookmarks()
      this.post({ type: "status", state: "ready" })
      await this.replayHistory(bridge, sessionID)
      if (this.bridge !== bridge || this.sessionID !== sessionID) return
      await this.resync()
      await this.focusConversation()
    } catch (err) {
      this.reportError(err, "mudar de sessão falhou")
    }
  }

  /**
   * Apaga uma sessão, com confirmação. Se era a activa, cria uma sessão nova
   * a seguir (e o `setSessionID` dela substitui a guardada no workspaceState).
   * Devolve false se for cancelado ou falhar.
   */
  async deleteSession(sessionID: string, title?: string): Promise<boolean> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      if (!bridge) throw new Error("Sem ligação ao servidor OpenCode.")
      const label = title ?? (await bridge.listSessions()).find((s) => s.id === sessionID)?.title ?? sessionID
      if (this.bridge !== bridge) return false
      const confirm = await vscode.window.showWarningMessage(`Apagar a sessão "${label}"?`, { modal: true }, "Apagar")
      if (confirm !== "Apagar") return false
      const wasActive = this.sessionID === sessionID
      await bridge.deleteSession(sessionID)
      // T57: apaga também os metadados de cliente desta sessão.
      const restMeta = { ...this.runtime.sessionMeta }
      delete restMeta[sessionID]
      this.runtime.persistSessionMeta(restMeta)
      // T70: a entrada de estilo da sessão apagada cai com ela.
      this.forgetOutputStyle(sessionID)
      this.runtime.notifySessionDeleted(sessionID, this)
      if (this.bridge !== bridge) return true
      if (wasActive) {
        // Sessão nova em vez de newSession(): a activa acabou de ser apagada
        // (abortá-la falharia) e a bridge continua a mesma.
        try {
          const sid = await bridge.createSession()
          if (this.bridge === bridge && !this.disposed) {
            this.busy = false
            this.setSessionID(sid)
            this.noteQuickCreatedSession(sid)
            this.post({ type: "sessionReset", sessionID: sid })
            this.post({ type: "status", state: "ready" })
          } else if (this.isQuickChat) {
            await bridge.deleteSession(sid).catch(() => undefined)
          }
        } catch (err) {
          this.reportError(err, "criar sessão após apagar a activa falhou")
        }
      }
      return true
    } catch (err) {
      this.reportError(err, "apagar sessão falhou")
      return false
    }
  }

  /**
   * Renomeia uma sessão (T47): `/rename` e o lápis do QuickPick de sessões.
   * O título já vem limpo por `cleanRenameTitle`; vazio não chama o
   * servidor. Renomear a activa refresca o título do separador (T42).
   */
  async renameSession(sessionID: string, title: string): Promise<void> {
    const clean = cleanRenameTitle(title)
    if (!clean) {
      this.post({ type: "error", message: "Indica um nome para a sessão." })
      return
    }
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      if (!bridge) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      await bridge.renameSession(sessionID, clean)
      if (this.sessionID === sessionID) this.noteSessionTitle(clean)
      this.output.appendLine(`[chat] sessão ${sessionID} renomeada para "${clean}"`)
    } catch (err) {
      this.reportError(err, "mudar o nome da sessão falhou")
    }
  }

  /** `/rename` (T47): com texto renomeia já; sem texto abre a InputBox com o título actual. */
  private async renameSlash(args: string): Promise<void> {
    const sid = this.sessionID
    if (!sid) {
      this.post({ type: "error", message: "Sem sessão activa para renomear." })
      return
    }
    const fromArgs = cleanRenameTitle(args)
    if (fromArgs) {
      await this.renameSession(sid, fromArgs)
      return
    }
    if (args.trim() !== "") {
      this.post({ type: "error", message: "Indica um nome para a sessão." })
      return
    }
    const current = this.sessionTitle ?? (await this.runtime.findSessionTitle(sid)) ?? ""
    const entered = await vscode.window.showInputBox({
      prompt: "Novo nome da sessão",
      value: current,
      validateInput: (value) => (cleanRenameTitle(value) ? undefined : "Indica um nome para a sessão."),
    })
    if (entered === undefined) return
    await this.renameSession(sid, entered)
  }

  /** `/fork [título]` (T47): ramifica a conversa inteira e muda esta conversa para o ramo. */
  private async forkSlash(requestedTitle: string): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      if (this.busy) {
        this.post({ type: "error", message: "O agente está ocupado. Espera que termine ou para-o primeiro." })
        return
      }
      const title = requestedTitle ? cleanRenameTitle(requestedTitle) : undefined
      if (requestedTitle && !title) {
        this.post({ type: "error", message: "Indica um título para o ramo, ou usa /fork sem título." })
        return
      }
      const originalTitle = this.sessionTitle ?? (await this.runtime.findSessionTitle(sid))
      const newID = await bridge.forkSession(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      const owner = this.runtime.registry.ownerOf(newID)
      if (owner !== undefined && owner !== this.id) {
        this.post({ type: "error", message: "Esta sessão já está aberta noutra conversa (sidebar ou separador)." })
        return
      }
      const finalTitle = title ?? forkTitle(originalTitle)
      await bridge.renameSession(newID, finalTitle)
      // T70: o ramo herda o estilo de saída da sessão de origem.
      this.copyOutputStyleToFork(sid, newID)
      this.setSessionID(newID)
      this.busy = false
      this.post({ type: "sessionReset", sessionID: newID })
      this.post({ type: "status", state: "ready" })
      this.noteSessionTitle(finalTitle)
      await this.replayHistory(bridge, newID)
      if (this.bridge !== bridge || this.sessionID !== newID) return
      await this.resync()
    } catch (err) {
      this.reportError(err, "ramificar a sessão falhou")
    }
  }

  /**
   * Botão "Ramificar aqui" (T47): a mesma guarda do `revertToMessage`
   * (`hasUserMessage` contra o histórico), mas sem tocar na sessão
   * original. O fork é exclusivo: o ramo fica com o que vem ANTES da
   * mensagem (probe no servidor real 1.19.6). Depois oferece abrir num
   * separador ou mudar esta conversa para o ramo.
   */
  private async forkFromMessage(messageID: string): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      if (this.busy) {
        this.post({ type: "error", message: "O agente está ocupado. Espera que termine ou para-o primeiro." })
        return
      }
      const targetID = typeof messageID === "string" ? messageID.trim() : ""
      const history = targetID ? await bridge.history(sid) : []
      if (this.bridge !== bridge || this.sessionID !== sid) return
      if (!hasUserMessage(history, targetID)) {
        this.post({
          type: "error",
          message: "Esta mensagem não está no histórico desta sessão, por isso não há ponto a partir do qual ramificar.",
        })
        return
      }
      const originalTitle = this.sessionTitle ?? (await this.runtime.findSessionTitle(sid))
      const newID = await bridge.forkSession(sid, targetID)
      if (this.bridge !== bridge) return
      const finalTitle = forkTitle(originalTitle)
      await bridge.renameSession(newID, finalTitle)
      const canOpenInEditor = this.openSessionInEditorHost !== undefined
      const choices: string[] = []
      if (canOpenInEditor) choices.push("Abrir num separador")
      choices.push("Mudar para aqui")
      const choice = await vscode.window.showInformationMessage(
        `Sessão ramificada: "${finalTitle}".`,
        ...choices,
      )
      if (choice === "Abrir num separador" && this.openSessionInEditorHost) {
        await this.openSessionInEditorHost(newID, finalTitle)
      } else if (choice === "Mudar para aqui") {
        if (this.bridge !== bridge || this.sessionID !== sid) return
        const owner = this.runtime.registry.ownerOf(newID)
        if (owner !== undefined && owner !== this.id) {
          this.post({ type: "error", message: "Esta sessão já está aberta noutra conversa (sidebar ou separador)." })
          return
        }
        // T70: o ramo herda o estilo de saída da sessão de origem.
        this.copyOutputStyleToFork(sid, newID)
        this.setSessionID(newID)
        this.busy = false
        this.post({ type: "sessionReset", sessionID: newID })
        this.post({ type: "status", state: "ready" })
        this.noteSessionTitle(finalTitle)
        await this.replayHistory(bridge, newID)
        if (this.bridge !== bridge || this.sessionID !== newID) return
        await this.resync()
      }
    } catch (err) {
      this.reportError(err, "ramificar aqui falhou")
    }
  }

  /**
   * `/btw <pergunta>` (T59): pergunta lateral num fork da sessão inteira,
   * com o mesmo modelo e o agente `plan` (só leitura). Funciona com a
   * conversa principal ocupada — o fork copia o que já está guardado e a
   * volta principal não é parada nem bloqueada. Problemas de parse ficam
   * no cartão; sem ligação/sessão fica o erro no chat.
   */
  private async btwSlash(args: string, modelID: string): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      const chosen =
        typeof modelID === "string" && modelID.trim() ? modelID : (this.activeModelID ?? this.modelOptions()[0].modelID)
      const parsed = this.parseModel(chosen?.trim() || this.modelOptions()[0].modelID)
      const fullModelID = `${parsed.providerID}/${parsed.modelID}`
      const variant = this.variantForModel(fullModelID)
      await this.sideQuestions.ask({
        bridge,
        mainSessionID: sid,
        question: args,
        providerID: parsed.providerID,
        modelID: parsed.modelID,
        ...(variant ? { variant } : {}),
      })
    } catch (err) {
      this.reportError(err, "pergunta lateral falhou")
    }
  }

  private reportError(err: unknown, context: string): void {
    const message = errorMessage(err)
    this.output.appendLine(`[chat] ${context}: ${message}`)
    this.post({ type: "error", message })
  }

  async restart(): Promise<void> {
    await this.runtime.restart()
  }

  /**
   * Botão "Agentes" desta conversa (T44, via comando ou via webview): abre
   * a página do agent-traces com a sessão desta conversa por omissão.
   * Público para o comando `opencodeChat.showAgents` da sidebar e para o
   * `ChatViewProvider`.
   */
  async showAgents(sessionID?: string): Promise<void> {
    const sid = typeof sessionID === "string" && sessionID.trim() !== "" ? sessionID.trim() : this.sessionID
    try {
      await this.runtime.traces.showAgents(sid)
    } catch (err) {
      this.output.appendLine(`[chat] mostrar agentes falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: errorMessage(err) })
    }
  }

  /** Lista de agentes configurados (T52): a fotografia actual, para o comando/hosts. */
  get agentsListSnapshot(): UiAgentsList | undefined {
    return this.agentsList
  }

  /**
   * Comando `opencodeChat.buildGraph` / clique na pílula do grafo (T45):
   * sem grafo gera (extract + cluster-only) e reinicia o servidor; com
   * grafo desactualizado corre o update incremental; com grafo fresco
   * só confirma a fotografia. Erros em pt-PT vão para o chat desta
   * conversa e para o canal de saída; a pílula repinta-se no fim.
   */
  async buildGraph(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]
    if (!folder) {
      void vscode.window.showInformationMessage("Abre uma pasta do projeto primeiro.")
      return
    }
    const workspace = folder.uri.fsPath
    try {
      const before = await readGraphSnapshot(workspace)
      const update = before.status === "stale"
      if (before.status === "fresh") {
        this.post({ type: "graphChanged", graph: before.state })
        return
      }
      await this.runtime.graphBuilder.buildOrUpdate(workspace, {
        update,
        onProgress: (building) => {
          if (building) {
            this.post({
              type: "graphChanged",
              graph: { ...before.state, label: "Grafo: a gerar…" },
              building: true,
            })
          }
        },
      })
      const after = await readGraphSnapshot(workspace)
      this.post({ type: "graphChanged", graph: after.state })
      void this.runtime.refreshGraphPill()
    } catch (err) {
      this.output.appendLine(`[chat] gerar grafo falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: errorMessage(err) })
      void this.runtime.refreshGraphPill()
    }
  }

  // ---------- Servidores MCP (T53) ----------

  /** Envia ao webview a fotografia actual dos servidores MCP (T53). */
  private async postMcp(): Promise<void> {
    if (this.disposed) return
    const bridge = this.bridge
    if (!bridge?.mcpStatus) return
    try {
      const servers = await bridge.mcpStatus()
      if (this.disposed || this.bridge !== bridge) return
      this.post({ type: "mcpChanged", servers, summary: mcpProblemSummary(servers) })
    } catch (err) {
      this.output.appendLine(`[chat] ler servidores MCP falhou: ${errorMessage(err)}`)
    }
  }

  /** Comando `opencodeChat.manageMcp` / slash `/mcp` / clique na pílula (T53). */
  async manageMcp(): Promise<void> {
    await this.showMcpPanel()
  }

  /** Host for the plugins handling (T72): dialogs, notice rows and restart. */
  private pluginsHost(): PluginsHost {
    return {
      postError: (m) => this.post({ type: "error", message: m }),
      log: (m) => this.output.appendLine(m),
      restartServer: () => this.runtime.restart(),
      postNotice: (level, text) => this.postNotice(level, text),
      baseFolderUri: () => this.baseFolder()?.uri,
      modelCatalog: () => this.modelOptions().map((m) => m.modelID),
    }
  }

  /** Painel `/plugins` (T72): lista, adiciona e remove pelo `opencode.json`. */
  async showPlugins(): Promise<void> {
    await showPluginsPanel(this.pluginsHost())
  }

  /** Comando da paleta "Importar plugin do Claude Code…" (T72). */
  async importCcPlugin(): Promise<void> {
    await importClaudeCodePlugin(this.pluginsHost())
  }

  /**
   * Painel `/mcp` (T53): QuickPick criado à mão com botões por servidor
   * (Ligar/Desligar/Autenticar/Ver ferramentas) e um item "Adicionar
   * servidor…" no fim. Cada acção volta a abrir o painel com a fotografia
   * nova; Esc fecha. O servidor `graphify` (T45) aparece como "gerido pela
   * extensão" e sem botões de ligar/desligar.
   */
  private async showMcpPanel(): Promise<void> {
    type McpPickItem = vscode.QuickPickItem & { serverName?: string; add?: boolean; preset?: boolean }
    const connectButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("plug"), tooltip: "Ligar" }
    const disconnectButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("unplug"), tooltip: "Desligar" }
    const authButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("key"), tooltip: "Autenticar" }
    const toolsButton: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon("tools"), tooltip: "Ver ferramentas" }
    let bridge: IOpencodeBridge | undefined
    let servers: UiMcpServer[] = []
    try {
      await this.ensureConnected()
      bridge = this.bridge
      if (!bridge?.mcpStatus) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      servers = await bridge.mcpStatus()
      if (this.bridge !== bridge) return
    } catch (err) {
      this.reportError(err, "listar servidores MCP falhou")
      return
    }
    const picker = vscode.window.createQuickPick<McpPickItem>()
    picker.title = "Servidores MCP"
    picker.placeholder = "Enter num servidor mostra as acções; «Adicionar servidor…» regista um novo"
    picker.matchOnDescription = true
    picker.canSelectMany = false
    const buttonsFor = (server: UiMcpServer): vscode.QuickInputButton[] => {
      if (server.managed) return []
      const buttons: vscode.QuickInputButton[] = []
      if (mcpCanConnect(server)) buttons.push(connectButton)
      if (mcpCanDisconnect(server)) buttons.push(disconnectButton)
      if (mcpCanAuthenticate(server)) buttons.push(authButton)
      buttons.push(toolsButton)
      return buttons
    }
    const hasPlaywright = servers.some((s) => s.name === PLAYWRIGHT_MCP_SERVER)
    picker.items = [
      ...servers.map((server) => ({
        label: server.name,
        description: server.managed ? `${server.label} · gerido pela extensão` : server.label,
        detail: server.error,
        serverName: server.name,
        buttons: buttonsFor(server),
      })),
      // T68: preset "Navegador (Playwright)" só quando ainda não existe
      // um servidor com esse nome (nunca o sobrescreve).
      ...(hasPlaywright
        ? []
        : [
            {
              label: `$(globe) ${PLAYWRIGHT_PRESET_LABEL}`,
              description: "MCP local playwright (npx @playwright/mcp@latest --headless) no projeto",
              preset: true,
            } as McpPickItem,
          ]),
      {
        label: "$(add) Adicionar servidor…",
        description: "Local ou remoto, só nesta sessão do servidor ou no projeto",
        add: true,
      } as McpPickItem,
    ]
    picker.onDidAccept(() => {
      const selected = picker.selectedItems[0]
      picker.hide()
      if (!selected) return
      if (selected.add) {
        void this.addMcpServer()
        return
      }
      if (selected.preset) {
        void this.addPlaywrightPreset()
        return
      }
      if (selected.serverName) void this.mcpServerActions(selected.serverName)
    })
    picker.onDidTriggerItemButton((ev) => {
      const item = ev.item
      if (!item.serverName) return
      const tooltip = ev.button.tooltip
      picker.hide()
      void (async () => {
        try {
          if (tooltip === connectButton.tooltip) await this.mcpConnect(item.serverName as string)
          else if (tooltip === disconnectButton.tooltip) await this.mcpDisconnect(item.serverName as string)
          else if (tooltip === authButton.tooltip) await this.mcpAuthenticate(item.serverName as string)
          else if (tooltip === toolsButton.tooltip) await this.showMcpTools(item.serverName as string)
        } catch (err) {
          this.reportError(err, "acção no servidor MCP falhou")
        }
      })()
    })
    picker.onDidHide(() => picker.dispose())
    picker.show()
    // A pílula do compositor repinta-se com a mesma fotografia (T53).
    this.post({ type: "mcpChanged", servers, summary: mcpProblemSummary(servers) })
  }

  /**
   * Preset "Navegador (Playwright)" (T68): the ONE flow, used by both the
   * `/mcp` panel and the `@browser`/`attachPageScreenshot` notice. Refuses
   * a lone `opencode.jsonc` (never creates a second config file), refuses
   * an existing `mcp.playwright`, reports an invalid `opencode.json`
   * BEFORE the confirmation, shows a pt-PT error on a read failure (never
   * an unhandled rejection), asks the modal pt-PT confirmation before
   * writing anything (it downloads and runs `@playwright/mcp` with npx at
   * the next server start, may need a browser), then saves through the
   * existing `saveMcpToProject` (which offers the restart). Cancel writes
   * nothing. Returns whether the preset was written.
   */
  private async addPlaywrightPreset(): Promise<boolean> {
    const folder = this.baseFolder()
    if (!folder) {
      this.post({ type: "error", message: "Abre uma pasta primeiro para guardar o preset do navegador." })
      return false
    }
    let cfgExists: boolean
    let jsoncExists: boolean
    let validJson: boolean
    try {
      const configs = await readProjectConfigs({ uri: folder.uri })
      cfgExists = configs.cfgExists
      jsoncExists = configs.jsoncExists
      validJson = await projectConfigValidJson({ uri: folder.uri })
    } catch (err) {
      this.reportError(err, "ler a configuração do projeto falhou")
      return false
    }
    if (!cfgExists && jsoncExists) {
      this.post({
        type: "error",
        message:
          "Só existe opencode.jsonc neste projeto: a extensão não cria um segundo ficheiro de config. Adiciona o preset à mão ao opencode.jsonc.",
      })
      return false
    }
    if (!validJson) {
      this.post({
        type: "error",
        message: "O opencode.json do projeto não é JSON válido (comentários não são aceites aqui). Corrige-o e tenta outra vez.",
      })
      return false
    }
    if (await this.projectConfigHasPlaywright()) {
      this.post({ type: "error", message: 'O projeto já tem um servidor MCP "playwright": nada foi alterado.' })
      return false
    }
    const ok = await showModal(
      "Adicionar o preset \"Navegador (Playwright)\" ao opencode.json do projeto? Na próxima vez que o servidor arrancar, ele descarrega e corre o pacote npm @playwright/mcp com npx e pode precisar de um navegador instalado.",
      "Adicionar preset",
    )
    if (ok !== "Adicionar preset") return false
    await this.saveMcpToProject(folder.uri, PLAYWRIGHT_MCP_SERVER, playwrightPresetConfig())
    return true
  }

  /**
   * `true` when the project config already has an `mcp.playwright` entry.
   * A read failure is a pt-PT error, never a silent "no config".
   */
  private async projectConfigHasPlaywright(): Promise<boolean> {
    const folder = this.baseFolder()
    if (!folder) return false
    try {
      const { cfgText, cfgExists } = await readProjectConfigs({ uri: folder.uri })
      if (!cfgExists) return false
      const parsed = parseProjectConfigOrEmpty(cfgText)
      return parsed !== undefined && projectHasPlaywrightMcp(parsed)
    } catch (err) {
      this.reportError(err, "ler a configuração do projeto falhou")
      return false
    }
  }

  /**
   * `true` when the preset is saved in the project config but the running
   * server does not list `playwright` yet (server not restarted since).
   */
  private async presetSavedNotRunning(servers: readonly { name: string; status: string }[]): Promise<boolean> {
    if (servers.some((s) => s.name === PLAYWRIGHT_MCP_SERVER)) return false
    return this.projectConfigHasPlaywright()
  }

  /** Menu de acções de um servidor MCP (Enter no item do painel, T53). */
  private async mcpServerActions(name: string): Promise<void> {
    const bridge = this.bridge
    if (!bridge?.mcpStatus) return
    let server: UiMcpServer | undefined
    try {
      server = (await bridge.mcpStatus()).find((s) => s.name === name)
    } catch (err) {
      this.reportError(err, "ler estado do servidor MCP falhou")
      return
    }
    if (!server) {
      this.post({ type: "error", message: `Servidor MCP não encontrado: ${name}` })
      return
    }
    type ActionItem = vscode.QuickPickItem & { action: string }
    const items: ActionItem[] = []
    if (server.managed) {
      items.push({ label: "$(info) Gerido pela extensão", description: "Não pode ser ligado/desligado aqui", action: "info" })
    } else {
      if (mcpCanConnect(server)) items.push({ label: "$(plug) Ligar", action: "connect" })
      if (mcpCanDisconnect(server)) items.push({ label: "$(unplug) Desligar", action: "disconnect" })
      if (mcpCanAuthenticate(server)) items.push({ label: "$(key) Autenticar", action: "auth" })
    }
    items.push({ label: "$(tools) Ver ferramentas", action: "tools" })
    const pick = await vscode.window.showQuickPick(items, {
      title: `MCP: ${server.name}`,
      placeHolder: server.error ?? server.label,
    })
    if (!pick || pick.action === "info") return
    try {
      if (pick.action === "connect") await this.mcpConnect(name)
      else if (pick.action === "disconnect") await this.mcpDisconnect(name)
      else if (pick.action === "auth") await this.mcpAuthenticate(name)
      else if (pick.action === "tools") await this.showMcpTools(name)
    } catch (err) {
      this.reportError(err, "acção no servidor MCP falhou")
    }
  }

  /** Liga um servidor MCP e repinta painel+pílula (T53). */
  private async mcpConnect(name: string): Promise<void> {
    const bridge = this.bridge
    if (!bridge?.mcpConnect) throw new Error("Sem ligação ao servidor OpenCode.")
    await bridge.mcpConnect(name)
    await this.refreshMcpAfterAction()
  }

  /** Desliga um servidor MCP e repinta painel+pílula (T53). */
  private async mcpDisconnect(name: string): Promise<void> {
    const bridge = this.bridge
    if (!bridge?.mcpDisconnect) throw new Error("Sem ligação ao servidor OpenCode.")
    await bridge.mcpDisconnect(name)
    await this.refreshMcpAfterAction()
  }

  /**
   * Autentica um servidor MCP (T53): o `auth.authenticate` do servidor abre o
   * navegador e espera pelo login. Não se chama `auth.start` antes: criava um
   * segundo pedido OAuth e uma segunda página, já sem validade.
   */
  private async mcpAuthenticate(name: string): Promise<void> {
    const bridge = this.bridge
    if (!bridge?.mcpAuthAuthenticate) throw new Error("Sem ligação ao servidor OpenCode.")
    void vscode.window.showInformationMessage(
      `A abrir a página de autenticação de "${name}" no navegador. Conclui o login lá; o estado actualiza-se sozinho.`,
    )
    await bridge.mcpAuthAuthenticate(name)
    await this.refreshMcpAfterAction()
  }

  /** Ferramentas de um servidor MCP (T53): as do `/tools` com o prefixo `<servidor>_`. */
  private async showMcpTools(name: string): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      if (!bridge) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      const chosen = this.activeModelID ?? this.modelOptions()[0].modelID
      const parsed = this.parseModel(chosen?.trim() || this.modelOptions()[0].modelID)
      const effectiveAgent = this.effectiveAgentForSend(undefined)
      const list = await bridge.listTools(parsed.providerID, parsed.modelID, effectiveAgent, this.permissionMode)
      if (this.bridge !== bridge) return
      const prefix = `${name}_`
      const tools = list.tools.filter((t) => t.name.startsWith(prefix))
      if (tools.length === 0) {
        void vscode.window.showInformationMessage(`O OpenCode não indica as ferramentas do servidor MCP "${name}". Se ele estiver ligado, o agente pode usá-las na mesma.`)
        return
      }
      const lines = tools.map((t) => {
        const head = t.summary ? `${t.name} — ${t.summary}` : t.name
        const params = t.parameters.length > 0 ? ` (${t.parameters.join(", ")})` : ""
        return `${head}${params}`
      })
      const picker = vscode.window.createQuickPick<vscode.QuickPickItem>()
      picker.title = `Ferramentas de ${name}`
      picker.placeholder = `${tools.length} ferramenta(s) · ${list.modelID}`
      picker.items = lines.map((label) => ({ label }))
      picker.onDidAccept(() => picker.hide())
      picker.onDidHide(() => picker.dispose())
      picker.show()
    } catch (err) {
      this.reportError(err, "listar ferramentas do servidor MCP falhou")
    }
  }

  /** Depois de uma acção do painel: nova fotografia na pílula e no painel (T53). */
  private async refreshMcpAfterAction(): Promise<void> {
    await this.postMcp()
    await this.showMcpPanel()
  }

  /**
   * Assistente "Adicionar servidor…" (T53): nome, tipo local (linha de
   * comando, dividida com aspas respeitadas) ou remoto (URL + cabeçalho
   * opcional — o valor é um segredo: nunca registado nem mostrado), e onde
   * guardar: só nesta sessão do servidor (`mcp.add`) ou no projeto
   * (`opencode.json`, preservando as outras chaves, depois oferece
   * reiniciar). Nunca escreve a config global.
   */
  private async addMcpServer(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]
    const kindPick = await vscode.window.showQuickPick(
      [
        { label: "$(symbol-file) Local", description: "Comando a correr nesta máquina", serverKind: "local" as const },
        { label: "$(globe) Remoto", description: "URL http/https (cabeçalho opcional)", serverKind: "remote" as const },
      ],
      { title: "Adicionar servidor MCP", placeHolder: "Tipo de servidor" },
    )
    if (!kindPick) return
    const name = await vscode.window.showInputBox({
      title: "Adicionar servidor MCP",
      prompt: "Nome do servidor (letras, números, hífen e underscore)",
      validateInput: (value) => mcpNameError(value),
    })
    if (name === undefined) return
    const cleanName = name.trim()
    if (!isValidMcpName(cleanName)) return
    let config: McpServerConfig | undefined
    if (kindPick.serverKind === "local") {
      const commandLine = await vscode.window.showInputBox({
        title: `MCP local: ${cleanName}`,
        prompt: "Linha de comando (aspas agrupam argumentos com espaços)",
        placeHolder: 'npx -y "@scope/pkg" --flag',
        validateInput: (value) => argvError(value),
      })
      if (commandLine === undefined) return
      config = localMcpConfig(commandLine)
    } else {
      const url = await vscode.window.showInputBox({
        title: `MCP remoto: ${cleanName}`,
        prompt: "URL do servidor remoto",
        placeHolder: "https://exemplo.com/mcp",
        validateInput: (value) => mcpRemoteUrlError(value),
      })
      if (url === undefined) return
      const headerName = await vscode.window.showInputBox({
        title: `MCP remoto: ${cleanName}`,
        prompt: "Nome do cabeçalho (opcional; vazio = sem cabeçalho)",
        placeHolder: "Authorization",
        validateInput: (value) => mcpHeaderNameError(value),
      })
      if (headerName === undefined) return
      let headerValue: string | undefined
      if (headerName.trim() !== "") {
        headerValue = await vscode.window.showInputBox({
          title: `MCP remoto: ${cleanName}`,
          prompt: "Valor do cabeçalho (segredo: não é mostrado nem registado)",
          password: true,
          validateInput: (value) => (value ? undefined : "Indica o valor do cabeçalho, ou volta atrás sem nome."),
        })
        if (headerValue === undefined) return
      }
      config = remoteMcpConfig(url, headerName.trim() === "" ? undefined : headerName, headerValue)
    }
    if (!config) return
    const where = await vscode.window.showQuickPick(
      [
        { label: "$(plug) Só nesta sessão do servidor", description: "Adiciona já; perde-se ao reiniciar o servidor", where: "session" as const },
        {
          label: "$(file-code) No projeto (opencode.json)",
          description: folder ? `${folder.name}/opencode.json` : "Sem pasta aberta",
          where: "project" as const,
        },
      ],
      { title: `Guardar "${cleanName}"`, placeHolder: "Onde guardar o servidor" },
    )
    if (!where) return
    if (where.where === "project") {
      if (!folder) {
        this.post({ type: "error", message: "Abre uma pasta do projeto primeiro para guardar no opencode.json." })
        return
      }
      // O opencode.json costuma ir para o git: um segredo nele tem de ser uma escolha.
      if (config.type === "remote" && config.headers && !Object.values(config.headers).every((v) => /\{env:\w+\}/.test(v))) {
        const ok = await vscode.window.showWarningMessage(
          "O valor do cabeçalho vai ficar em texto simples no opencode.json do projeto. Se esse ficheiro for para o git, o segredo fica exposto. Em alternativa, usa {env:NOME_DA_VARIAVEL} como valor.",
          { modal: true },
          "Guardar mesmo assim",
        )
        if (ok !== "Guardar mesmo assim") return
      }
      await this.saveMcpToProject(folder.uri, cleanName, config)
      return
    }
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      if (!bridge?.mcpAdd) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      await bridge.mcpAdd(cleanName, config)
      // O valor do cabeçalho nunca vai para o canal de saída (T53).
      this.output.appendLine(`[chat] servidor MCP "${cleanName}" adicionado só nesta sessão do servidor`)
      void vscode.window.showInformationMessage(`Servidor MCP "${cleanName}" adicionado.`)
      await this.refreshMcpAfterAction()
    } catch (err) {
      this.reportError(err, "adicionar servidor MCP falhou")
    }
  }

  /**
   * Guarda um servidor MCP no `opencode.json` do projeto (T53): lê o ficheiro
   * (ausente vale `{}`), funde a entrada `mcp` preservando as outras chaves
   * e a formatação tanto quanto possível (mesma indentação), e oferece
   * reiniciar o servidor. JSON inválido (comentários incluídos) aborta com
   * erro em pt-PT — nunca escreve a config global.
   */
  private async saveMcpToProject(folderUri: vscode.Uri, name: string, config: McpServerConfig): Promise<void> {
    // T62: a leitura/escrita do opencode.json vive em `src/projectConfig.ts`
    // (partilhada com T65/T72); aqui só a fusão MCP e o comportamento visível.
    const result = await updateProjectConfig(folderUri, (current) =>
      mergeMcpIntoProjectConfig(current, name, config),
    )
    if (result.kind === "error") {
      this.post({ type: "error", message: result.message })
      return
    }
    if (result.kind === "readError") {
      this.reportError(new Error(result.message), "guardar servidor MCP no projeto falhou")
      return
    }
    if (result.kind === "noop") return
    this.output.appendLine(`[chat] servidor MCP "${name}" guardado no opencode.json do projeto`)
    await offerRestartAfterConfigWrite(
      `Servidor MCP "${name}" guardado em opencode.json.`,
      () => this.runtime.restart(),
      () => this.postMcp(),
    )
  }

  /** Host for the browser screenshot flow (T68): dialogs, chip and temp session. */
  private browserHost(): BrowserHost {
    return {
      postError: (m) => this.post({ type: "error", message: m }),
      log: (m) => this.output.appendLine(m),
      bridge: () => this.bridge,
      addChip: (item) => {
        this.chips.set(item.chip.id, item)
        this.postChips()
      },
      chipCount: () => [...this.chips.values()].filter((c) => c.chip.kind === "image").length,
      activeSessionID: () => this.sessionID,
      isDisposed: () => this.disposed,
      activeModelID: () => this.activeModelID ?? this.modelOptions()[0]?.modelID,
      modelSupportsImages: () => {
        const id = this.activeModelID ?? this.modelOptions()[0]?.modelID
        const option = this.modelOptions().find((m) => m.modelID === id)
        return option?.images
      },
      agentForSend: () => this.effectiveAgentForSend(undefined),
      createScreenshotSession: (bridge) => {
        const session = new ScreenshotSession(this.browserHost(), bridge)
        this.screenshotSession = session
        return session
      },
      // Item 2: the screenshot notice runs the same action as the
      // `@browser` mention, through this one host callback.
      offerMcpNotConnected: (servers) => this.offerMcpNotConnected(servers),
    }
  }

  /**
   * Comando `opencodeChat.attachPageScreenshot` (T68): captura de página
   * como chip de imagem. `screenshotInProgress` is set BEFORE the first
   * await, so two quick calls cannot both pass; a second call says so.
   * An `ensureConnected()` failure is a pt-PT error, never an unhandled
   * rejection. The started session id is captured after the connection
   * (item 5) inside `attachPageScreenshot` via the host.
   */
  async attachPageScreenshotCommand(): Promise<void> {
    if (this.screenshotInProgress) {
      this.post({ type: "error", message: "Já há uma captura de página a decorrer nesta conversa: espera que termine." })
      return
    }
    this.screenshotInProgress = true
    try {
      await this.ensureConnected()
    } catch (err) {
      this.screenshotInProgress = false
      this.reportError(err, "ligar ao servidor falhou")
      return
    }
    const host = this.browserHost()
    try {
      await attachPageScreenshot(host)
    } finally {
      this.screenshotInProgress = false
      const session = this.screenshotSession
      this.screenshotSession = undefined
      session?.dispose()
    }
  }

  /**
   * Desliga este controlador (T42): subscriptions próprias (mensagens do
   * webview, contexto implícito) e a propriedade da sessão no registo.
   * Não toca na bridge partilhada, no servidor, na sessão do servidor nem
   * em permissões pendentes: fechar um separador não apaga a conversa nem
   * rejeita pedidos — eles voltam se a sessão for reaberta.
   */
  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    // T68: fechar a conversa apaga a sessão temporária da captura, se houver.
    void this.screenshotSession?.delete()
    this.screenshotSession = undefined
    // T59: fechar a conversa apaga o fork da pergunta lateral, se houver.
    this.sideQuestions.dispose(this.bridge)
    // T71: disposing this conversation stops a dictation IT owns (the
    // shared controller keeps running for the others; it is never
    // disposed here).
    void this.runtime.dictation.stopForHost(this.dictationHost())
    // T69: closing the conversation drops its diff comments AND its host.
    this.runtime.diffComments.unregisterHost(this.id)
    // Campo opcional: nunca criar um corredor só para o descartar.
    this.statusLineRunner?.dispose()
    this.statusLineRunner = undefined
    this.messageSub?.dispose()
    for (const sub of this.implicitSubs) sub.dispose()
    this.webview = undefined
    this.webviewReady = false
    // Chat inline (T60): nenhuma decoração "a trabalhar…" fica para trás.
    this.hideAllInlineWorking()
    this.inlineRequests.clear()
    // Chat rápido (T60): fechar apaga só as sessões que esta quick chat
    // criou (nunca a "sessão actual" às cegas); o que não se conseguir
    // apagar agora fica pendente para a próxima ligação.
    if (this.isQuickChat) void this.runtime.deleteQuickChatSessions(this, this.sessionID, [...this.quickCreated], this.quickKept)
    this.runtime.unregister(this)
  }

  /** Esta conversa é uma quick chat efémera (T60)? */
  get isQuick(): boolean {
    return this.isQuickChat
  }

  /** Sessões criadas por esta quick chat (cópia, para a runtime). */
  quickCreatedSessionIDs(): string[] {
    return [...this.quickCreated]
  }

  /** Marca uma sessão como criada por esta quick chat (só nascidas aqui). */
  noteQuickCreatedSession(sessionID: string | undefined): void {
    if (!this.isQuickChat || this.quickKept || !sessionID) return
    if (!this.quickCreated.has(sessionID)) {
      this.quickCreated.add(sessionID)
      // Pendente já: uma janela que fecha/cai a seguir não perde o id.
      this.runtime.addQuickPending([sessionID])
    }
  }

  /** Uma conversa não-quick adoptou esta sessão: deixa de ser efémera. */
  unmarkQuickCreatedSession(sessionID: string | undefined): void {
    if (!sessionID) return
    this.quickCreated.delete(sessionID)
    this.runtime.removeQuickPending([sessionID])
  }

  /**
   * "Manter" da quick chat (T60): a conversa deixa de ser efémera — a
   * barra some e as sessões próprias ficam, sem apagar nada depois.
   */
  keepQuickChat(): void {
    if (!this.isQuickChat || this.quickKept) return
    this.quickKept = true
    this.runtime.removeQuickPending([...this.quickCreated])
    // Sessões criadas depois do "Manter" já não são efémeras.
    this.quickCreated.clear()
    this.post({ type: "quickChat", quick: false })
    // O título do separador passa do fixo "Chat rápido" ao da sessão.
    if (this.sessionID) this.runtime.notifySessionChanged(this)
  }

  /** A quick chat ainda é efémera (não foi mantida)? */
  get quickEphemeral(): boolean {
    return this.isQuickChat && !this.quickKept
  }
  // ---------- Webview ----------

  /** HTML do webview (CSP com nonce, T42: o mesmo para vista e separadores). */
  renderHtml(webview: vscode.Webview, mediaRoot: vscode.Uri): string {
    const nonce = randomBytes(16).toString("base64")
    const css = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, "chat.css"))
    const js = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, "chat.js"))
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
      `img-src ${webview.cspSource} data:`,
      `font-src ${webview.cspSource}`,
    ].join("; ")
    return `<!DOCTYPE html>
<html lang="pt-PT">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
</head>
<body>
<div id="app"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`
  }

  /**
   * Envia já se o webview estiver pronto; senão guarda em fila. Controlador
   * desligado não posta nem acumula (fechar o separador cala a conversa).
   * Regista os ids mostrados (mensagens do utilizador e parts) só para os
   * comandos internos de teste provarem o isolamento entre conversas.
   */
  private post(msg: ToWebview): void {
    if (this.disposed) return
    if (msg.type === "userMessage") this.renderedIDs.push(msg.id)
    else if (msg.type === "partUpdate") this.renderedIDs.push(msg.part.id)
    else if (msg.type === "partDelta") this.renderedIDs.push(msg.partID)
    if (this.webview && this.webviewReady) {
      void this.webview.postMessage(msg)
    } else {
      this.queue.push(msg)
    }
  }
  private flushQueue(): void {
    const pending = this.queue
    this.queue = []
    pending.forEach((m) => this.post(m))
  }

  private postChips(): void {
    this.post({ type: "chips", chips: [...this.chips.values()].map((c) => c.chip) })
  }

  /** Definição `opencodeChat.implicitContext` (T21), ligada por defeito. */
  private implicitContextEnabled(): boolean {
    return vscode.workspace.getConfiguration("opencodeChat").get<boolean>("implicitContext") ?? true
  }

  /**
   * Recalcula a sugestão de contexto implícito (T21) do editor activo e
   * avisa o webview só quando ela muda (ou com `force`, ao repor a vista).
   * Só um ficheiro do workspace entra: esquema que não `file` ou caminho
   * fora das pastas abertas não gera sugestão nenhuma — nada que depois se
   * pudesse anexar viola a guarda de caminhos. Sem vista pronta a sugestão
   * fica guardada no rastreador e o `ready` repô-la-á; o chip a activar é
   * reconstruído a cada leitura, para a selecção nunca sair velha.
   */
  private refreshImplicitContext(force = false): void {
    const enabled = this.implicitContextEnabled()
    const editor = vscode.window.activeTextEditor
    // T67: a validação usa `validationFolders()` (a raiz da worktree).
    const folders = this.validationFolders()
    const inside =
      !!editor &&
      folders.length > 0 &&
      isInsideFolders(editor.document.uri.fsPath, folders, process.platform, realPathResolver)
    // T71: the dictation document must never appear as an implicit
    // context suggestion or chip while dictation is running.
    const isDictationDoc = !!editor && this.runtime.dictation.ownsDocument(editor.document.uri.toString())
    const usable =
      enabled && editor && !isDictationDoc && editor.document.uri.scheme === "file" && inside
        ? editor
        : undefined
    const candidate = usable ? implicitCandidateForEditor(usable) : null
    const explicit = [...this.chips.values()].map((c) => c.chip)
    const { suggestion, changed } = this.implicitTracker.update(candidate, enabled, explicit)
    this.implicitItem =
      suggestion && usable
        ? suggestion.kind === "selection"
          ? selectionToPart(usable)
          : fileToPart(usable.document.uri)
        : undefined
    if ((changed || force) && this.webview && this.webviewReady) {
      this.post({ type: "implicitContext", suggestion })
    }
  }

  /**
   * Clique no chip esbatido (T21): activa a sugestão guardada, recalculada
   * do editor já — o webview não manda caminho nem texto, por isso não há
   * nada para validar do lado dele. Activar é meter o chip nos explícitos
   * como qualquer `addFileChip`; o recálculo a seguir, já com ele anexado,
   * esconde a sugestão. Sem sugestão (desligado, sem editor, ou já anexado)
   * não faz nada.
   */
  private activateImplicitContext(): void {
    this.refreshImplicitContext()
    const item = this.implicitItem
    if (!item) return
    this.chips.set(item.chip.id, item)
    this.postChips()
    this.refreshImplicitContext()
  }

  /** Imagem colada ou largada no chat (T51): vira chip com miniatura e segue como os outros chips. */
  private attachImage(msg: { mime: string; filename: string; dataBase64: string }): void {
    const attached = [...this.chips.values()].filter((c) => c.chip.kind === "image").length
    const result = toImageAttachment(msg, attached)
    if ("error" in result) {
      this.post({ type: "error", message: result.error })
      // O webview já contou esta imagem: repõe a contagem dele.
      this.postChips()
      return
    }
    const { mime, filename, url } = result.image
    const id = randomUUID()
    this.chips.set(id, {
      chip: { id, label: filename, kind: "image", thumb: url },
      part: { type: "file", mime, filename, url },
    })
    this.postChips()
  }

  private async onMessage(msg: FromWebview): Promise<void> {
    try {
      await this.dispatch(msg)
    } catch (err) {
      this.output.appendLine(`[chat] erro: ${errorMessage(err)}`)
      this.post({ type: "error", message: errorMessage(err) })
    }
  }

  private async dispatch(msg: FromWebview): Promise<void> {
    switch (msg.type) {
      case "ready":
        return this.onReady()
      case "selectModel":
        // Modelo do seletor (T26): alimenta a barra de estado; a escolha em
        // si continua guardada no estado da vista, como hoje.
        this.setActiveModel(msg.modelID)
        return
      case "pickModel":
        // Clique na pílula do modelo (T35): o mesmo QuickPick do `/model`.
        return this.pickModel("")
      case "setEffort":
        // Escolha no menu da pílula do esforço (T41): valida, guarda por
        // modelo e confirma com `effortChanged`.
        return this.setEffortFromWebview(msg.modelID, msg.variant)
      case "setAgent":
        // Escolha na pílula do agente (T52): valida contra os primários,
        // guarda por conversa e confirma com `agentsChanged`/`agentChanged`.
        return this.setAgentFromWebview(msg.agent)
      case "pickOutputStyle":
        // Clique na pílula do estilo (T70): o mesmo QuickPick do `/output-style`.
        return this.outputStyleSlash("")
      case "createAgent":
        // "Criar agente…" do bloco `/agents` (T52).
        return this.createAgent()
      case "send":
        this.setActiveModel(msg.modelID)
        return this.send(msg.text, msg.modelID, msg.agent, msg.delivery)
      case "shell":
        this.setActiveModel(msg.modelID)
        return this.sendShell(msg.command, msg.modelID, msg.agent)
      case "removeQueued":
        if (this.messageQueue.remove(msg.id)) this.postQueue()
        return
      case "reorderQueued":
        // Reordenar a fila (T55, drag-and-drop): o núcleo limita o índice.
        if (this.messageQueue.move(msg.id, msg.toIndex)) this.postQueue()
        return
      case "sendQueuedNow":
        // "Enviar agora" (T55): entrega já como steer; com a fila a correr
        // como dreno, é o `sendQueuedNow` quem entrega directamente.
        return this.sendQueuedNow(msg.id)
      case "editQueued":
        // "Editar" (T55): o texto e os chips voltam ao compositor.
        return this.editQueued(msg.id)
      case "resumeQueue":
        // "Retomar fila" (revisão T18): levanta a pausa do erro de quota/
        // `session.error` e drena já a mais antiga, se a sessão estiver idle.
        this.messageQueue.resume()
        this.postQueue()
        void this.drainQueue()
        return
      case "clearQueue":
        // "Limpar" da fila pausada (revisão T18): esvazia e levanta a pausa.
        if (this.messageQueue.size > 0 || this.messageQueue.paused) {
          this.messageQueue.clear()
          this.postQueue()
        }
        return
      case "slash":
        this.setActiveModel(msg.modelID)
        return this.slash(msg.name, msg.args, msg.modelID, msg.agent)
      case "abort":
        // T63: Parar/Esc desarma a notificação desta volta (o utilizador parou-a).
        this.turnAbortedByUser = true
        // Parar (botão "Parar" ou `Esc` no input, T18) limpa também a fila:
        // senão a mensagem seguinte era enviada mal o agente parasse e o
        // "parar" não parava nada. Limpar levanta também a pausa (revisão T18).
        if (this.messageQueue.size > 0 || this.messageQueue.paused) {
          this.messageQueue.clear()
          this.postQueue()
        }
        this.staleIdleUntil = 0
        // T62: parar cancela o `Stop` desta volta (os `idle`/erros que se
        // seguem não o correm) e repõe o contador de reentradas. A actividade
        // sobe também: um hook em curso (submit ou Stop) fica obsoleto.
        this.stopTurnAborted = true
        this.stopArmed = undefined
        this.stopCountInRow = 0
        this.hookActivity++
        this.hookStops++
        // T65: Parar invalida classificações em curso (nunca aprova depois de parar).
        this.autoGeneration++
        // C2: o cartão volta já — ninguém espera pelo veredicto tardio.
        this.showPendingPermissionCards()
        // T62: Parar também mata o hook de submissão/Stop desta conversa que
        // esteja a correr (o resultado dele fica obsoleto com a actividade).
        this.runtime.hookRunner.killForSession(this.sessionID)
        if (this.bridge && this.sessionID) await this.bridge.abort(this.sessionID)
        return
      case "newSession":
        return this.newSession()
      case "listSessions":
        return this.showSessions()
      case "removeChip":
        this.chips.delete(msg.id)
        this.postChips()
        // Tirado um chip explícito, a sugestão implícita pode voltar (T21).
        this.refreshImplicitContext()
        return
      case "attachImage":
        this.attachImage(msg)
        return
      case "activateImplicitContext":
        this.activateImplicitContext()
        return
      case "mentionQuery":
        return this.mentionQuery(msg.query)
      case "addFileChip":
        return this.addFileChip(msg.path)
      case "addMentionChip":
        return this.addMentionChip(msg.item)
      case "addUrlChip":
        return this.addUrlChip(msg.url)
      case "addBrowserChip":
        return this.addBrowserChip()
      case "addBrowserUrlChip":
        return this.addBrowserUrlChip(msg.url)
      case "permissionReply":
        return this.permissionReply(msg.sessionID, msg.permissionID, msg.response)
      case "permissionAlwaysProject":
        // T65: "Sempre neste projeto" — the extension takes type/patterns
        // from its own pending request, never from the webview.
        return this.permissionAlwaysProject(msg.sessionID, msg.permissionID)
      case "questionReply":
        return this.questionReply(msg.questionID, msg.answers)
      case "questionReject":
        return this.questionReject(msg.questionID)
      case "revertToMessage":
        return this.revertToMessage(msg.messageID)
      case "checkpointVariant":
        // T64: variantes do menu "Voltar a este ponto".
        return this.checkpointVariant(msg.messageID, msg.variant)
      case "forkFromMessage":
        return this.forkFromMessage(msg.messageID)
      case "editUserMessage":
        return this.editUserMessage(msg.messageID)
      case "resendEditedMessage":
        return this.resendEditedMessage(msg.messageID, msg.text, msg.modelID, msg.agent)
      case "redoRevert":
        return this.redoRevert()
      case "setMode":
        if (isPermissionMode(msg.mode)) this.setPermissionMode(msg.mode)
        return
      case "viewFileDiff":
        return this.viewFileDiff(msg.file)
      case "viewAllChanges":
        return this.viewAllChanges()
      case "setFileReviewed":
        // T69: webview data is untrusted — re-validate in the handler.
        this.setFileReviewed(msg.file, msg.reviewed)
        return
      case "sendDiffComments":
        void this.sendDiffComments()
        return
      case "keepFileChange":
        return this.keepFileChange(msg.file)
      case "undoFileChange":
        return this.undoFileChange(msg.file)
      case "keepAllFileChanges":
        return this.keepAllFileChanges()
      case "undoAllFileChanges":
        return this.undoAllFileChanges()
      case "openFile":
        return this.openFile(msg.path, msg.startLine, msg.endLine)
      case "openExternal":
        return this.openExternal(msg.url)
      case "showAgents":
        // Botão "Agentes" do cabeçalho (T44): a sessão é a desta conversa
        // (ou a indicada); a runtime garante o servidor do agent-traces e
        // abre a página no Simple Browser.
        return this.showAgentsFromWebview(msg.sessionID)
      case "showSubagentTrace":
        return this.showSubagentTrace(msg.sessionID)
      case "stopTask":
        // T63: "Parar" de uma tarefa (linha da tool / lista do `/tasks`).
        return this.stopTask(msg.sessionID)
      case "openTasks":
        // T63: clique na pílula "N tarefas" — o mesmo do slash `/tasks`.
        return this.showTasks()
      case "buildGraph":
        // Clique na pílula do grafo (T45): gera quando falta, actualiza
        // quando está desactualizado; a runtime repinta todas as pílulas.
        return this.buildGraph()
      case "copyTurn":
        return this.copyTurn(msg.messageID)
      case "copyUserMessage":
        return this.copyUserMessage(msg.messageID)
      case "toggleBookmark":
        return this.toggleBookmark(msg.messageID)
      case "manageMcp":
        // Clique na pílula MCP (T53): o mesmo painel do `/mcp`.
        return this.showMcpPanel()
      case "openPlanReview":
        // Barra de revisão do plano (T56): "Abrir plano".
        return this.openPlanReview(msg.messageID)
      case "implementPlan":
        // "Implementar" (T56): sai do Plan e envia o texto do documento.
        return this.implementPlan(msg.messageID, msg.modelID, msg.agent)
      case "sendPlanFeedback":
        // "Enviar feedback" (T56): fica no Plan e envia diff + comentários.
        return this.sendPlanFeedback(msg.messageID, msg.modelID, msg.agent)
      case "rejectPlan":
        // "Rejeitar" (T56): fica no Plan e fecha a barra.
        return this.rejectPlan(msg.messageID)
      case "dismissSideQuestion":
        // T59: "Fechar" do cartão /btw — apaga o fork e esconde o cartão.
        await this.sideQuestions.dismiss(this.bridge)
        this.post({ type: "sideQuestion", card: null })
        return
      case "toggleDictation":
        // Microphone button (T71): the webview says what it wants
        // (`recording` = the state its button shows); the single
        // shared controller owns the dictation.
        return this.toggleDictation(msg.recording === true)
      case "insertCodeBlock":
        return this.insertCodeBlock(msg.text)
      case "applyCodeBlock":
        return this.applyCodeBlock(msg.file, msg.text)
      case "runCodeBlock":
        return this.runCodeBlock(msg.language, msg.text)
      case "keepQuickChat":
        // "Manter" da quick chat (T60): deixa de ser efémera.
        this.keepQuickChat()
        return
    }
  }

  private async onReady(): Promise<void> {
    this.webviewReady = true
    if (this.bridge && this.sessionID) {
      // Catálogo ainda a caminho (vista aberta durante a ligação): espera a
      // mesma leitura em curso, para o `init` não sair com a lista provisória.
      if (!this.catalog) await this.loadProviderCatalog(this.bridge)
      this.post(this.initMessage())
      // T73: the recreated webview relearns the alias data (pill).
      this.postModelAliases()
      // Esforço do modelo inicial (T41): restaura o guardado desse modelo.
      this.postEffortChangedFor(this.activeModelID ?? this.modelOptions()[0].modelID)
      // Estilo de saída (T70): repõe o da sessão activa e a linha conhecida.
      this.postOutputStyle()
      this.postStatusLine()
      // Dictation (T71): a recreated view learns whether a dictation
      // is recording for this conversation (never a webview guess).
      const recording = this.runtime.dictation.owner === this.dictationHost()
      this.post({ type: "dictationState", recording })
      // Agentes da pílula (T52): repõe a lista conhecida (ou lê-a já se a
      // vista abriu durante a ligação, como o catálogo acima).
      if (!this.agentsList) {
        try {
          await this.loadAgentsList()
        } catch {
          // sem lista: a pílula cai para build/plan
        }
      }
      this.onAgentsLoaded()
      this.flushQueue()
      // Vista re-resolvida: repõe o estado já existente.
      this.post({ type: "sessionReset", sessionID: this.sessionID })
      // Barra da quick chat (T60): só nesta conversa efémera.
      if (this.isQuickChat && !this.quickKept) this.post({ type: "quickChat", quick: true })
      this.postBookmarks()
      // T69: a recreated webview relearns the pending diff comments.
      this.postDiffCommentCount()
      // Barra de revisão do plano (T56): repõe-se do histórico já com o
      // turno pronto, sem voltar a abrir o documento.
      void this.resyncPlanReview()
      // As bolhas voltam do histórico já com o id real (T17): os provisórios
      // pendentes eram da vista anterior e já não têm bloco onde trocar.
      this.pendingUserMessages.clear()
      await this.replayHistory(this.bridge, this.sessionID)
      this.postChips()
      this.postPendingPermissions()
      this.postPendingQuestions()
      this.postTodos()
      this.postFileChanges()
      this.postQueue()
      // Pílula do grafo (T45): fotografia do disco, como os todos/alterações.
      void this.postGraph()
      // Pílula MCP (T53): fotografia do servidor, como a do grafo.
      void this.postMcp()
      // O editor activo pode ter mudado com a vista fechada: a sugestão
      // implícita repõe-se já (T21), mesmo que igual à anterior.
      this.refreshImplicitContext(true)
      void this.postSlashCommands()
      await this.resync()
      return
    }
    // Sem ligação, liga-se primeiro (T26): o `connect` lê o catálogo de
    // `config.providers`, e o primeiro `init` já traz os modelos dos
    // providers — uma lista provisória primeiro faria o webview deitar fora
    // o modelo guardado no estado da vista por não o encontrar nela.
    try {
      await this.ensureConnected()
    } catch (err) {
      // Só escapa da ligação o erro anterior ao try do `connect` (sem pasta
      // aberta); os outros já foram registados e mostrados lá dentro.
      this.output.appendLine(`[chat] erro: ${errorMessage(err)}`)
      this.post({ type: "error", message: errorMessage(err) })
    }
    this.post(this.initMessage())
    // T73: the recreated webview relearns the alias data (pill).
    this.postModelAliases()
    // Esforço do modelo inicial (T41): restaura o guardado desse modelo.
    this.postEffortChangedFor(this.activeModelID ?? this.modelOptions()[0].modelID)
    // Agentes da pílula (T52): a ligação acabou de nascer — lê a lista já
    // (o `connect` também a pede para todas as conversas).
    if (this.bridge && !this.agentsList) {
      try {
        await this.loadAgentsList()
      } catch {
        // sem lista: a pílula cai para build/plan
      }
    }
    this.onAgentsLoaded()
    this.flushQueue()
    // Barra da quick chat (T60): também na primeira ligação (sem sessão ainda).
    if (this.isQuickChat && !this.quickKept) this.post({ type: "quickChat", quick: true })
    // Estilo/linha de estado (T70): fotografia da sessão, também sem ligação.
    this.postOutputStyle()
    this.postStatusLine()
    // Pílula do grafo (T45): fotografia do disco, também sem ligação ainda.
    void this.postGraph()
    // Pílula MCP (T53): fotografia do servidor, também sem ligação ainda.
    void this.postMcp()
    this.refreshImplicitContext(true)
  }

  /** Envia ao webview a fotografia actual do grafo do projeto (T45). */
  private async postGraph(): Promise<void> {
    if (this.disposed) return
    const state = await this.runtime.graphSnapshot()
    if (this.disposed) return
    this.post({ type: "graphChanged", graph: state })
  }

  /** `opencodeChat.models` e se foi o utilizador quem o definiu (não é o default do `package.json`). */
  private configuredModels(): { models: ModelOption[]; userDefined: boolean } {
    const cfg = vscode.workspace.getConfiguration("opencodeChat")
    const inspected = cfg.inspect<ModelOption[]>("models")
    return {
      models: cfg.get<ModelOption[]>("models") ?? [],
      userDefined:
        inspected?.globalValue !== undefined ||
        inspected?.workspaceValue !== undefined ||
        inspected?.workspaceFolderValue !== undefined,
    }
  }

  /**
   * Modelos do seletor (T26): os de `config.providers` (catálogo da ligação),
   * filtrados/ordenados por `opencodeChat.models` quando o utilizador o definiu
   * (`resolveModelOptions` em `core/model.ts`). Antes da leitura do catálogo —
   * ou se ela falhar — vale a lista configurada (o default do `package.json`),
   * como antes; o primeiro é o predefinido, como hoje.
   */
  private modelOptions(): ModelOption[] {
    const { models, userDefined } = this.configuredModels()
    const resolved = resolveModelOptions(this.catalog?.models ?? [], models, userDefined).models
    return resolved.length > 0 ? resolved : DEFAULT_MODELS
  }

  /** Reenvia a lista de modelos ao webview (catálogo lido ou definição mudada), sem tocar no resto do `init`. */
  private postModels(): void {
    const models = this.modelOptions()
    this.post({ type: "models", models, defaultModelID: models[0].modelID })
    // T73: the alias list is projected onto the (possibly new) model list.
    this.postModelAliases()
  }

  // T73: alias data for the composer pill — replaces the previous list;
  // an empty list clears it. Built from the runtime's last known aliases,
  // restricted to models in the current list.
  private postModelAliases(): void {
    const msg = this.runtime.aliasesMessageFor(this.modelOptions())
    // T73: record the last message really posted (test hook reads this,
    // it does not recompute the alias list).
    this.lastPostedModelAliases = msg.aliases
    this.post(msg)
  }

  /**
   * Uma linha por modelo configurado que não existe nos providers (T26): fica
   * de fora do seletor. Sem modelos descobertos, uma linha só para a reserva.
   */
  private logMissingConfiguredModels(): void {
    const discovered = this.catalog?.models ?? []
    if (discovered.length === 0) {
      this.output.appendLine("[modelos] config.providers não devolveu modelos; a usar a lista configurada.")
      return
    }
    const { models, userDefined } = this.configuredModels()
    if (!userDefined) return
    for (const missing of resolveModelOptions(discovered, models, userDefined).missing) {
      this.output.appendLine(
        `[modelos] modelo configurado não encontrado nos providers, fica de fora do seletor: ${missing.modelID}`,
      )
    }
  }

  /** Mudou `opencodeChat.models`: recalcula dos modelos já descobertos (sem nova leitura) e reenvia a lista. */
  private onModelsConfigurationChanged(): void {
    if ((this.catalog?.models.length ?? 0) > 0) this.logMissingConfiguredModels()
    this.syncActiveModelWithList()
    this.postModels()
    // A lista pode ter mudado de variantes (T41): repõe o esforço do activo.
    this.postEffortChangedFor(this.activeModelID ?? this.modelOptions()[0].modelID)
  }

  /**
   * Se o modelo activo da barra já não está na lista actual, acerta-o para o
   * primeiro (o predefinido); o webview confirma depois com `selectModel`
   * quando o modelo guardado dele existe na lista.
   */
  private syncActiveModelWithList(): void {
    const models = this.modelOptions()
    if (!this.activeModelID || !models.some((m) => m.modelID === this.activeModelID)) {
      this.activeModelID = models[0].modelID
      this.emitStatusBar()
    }
  }

  // ---------- Barra de estado (T26) ----------

  private emitStatusBar(): void {
    this.runtime.emitStatusBarFor(this)
  }
  /** Actualiza a actividade desta conversa (a runtime pinta se for a principal). */
  setServerActivity(activity: ServerActivity): void {
    this.serverActivity = activity
    this.emitStatusBar()
  }

  /** Modelo activo da barra: só um da lista actual; vazio ou desconhecido não mexe em nada. */
  private setActiveModel(modelID: string): void {
    const id = modelID.trim()
    if (!id || this.activeModelID === id) return
    if (!this.modelOptions().some((m) => m.modelID === id)) return
    this.activeModelID = id
    this.emitStatusBar()
    // Ao mudar de modelo, o esforço repõe-se do guardado desse modelo (T41).
    this.postEffortChangedFor(id)
    // T70: modelo novo -> fotografia nova da linha de estado (em fundo).
    this.requestStatusLine()
  }

  // ----- T70: linha de estado -----

  /**
   * Fotografia actual para o comando da linha de estado (valores
   * desconhecidos = `null`). Construída quando a corrida arranca (o
   * corredor chama isto), não quando o gatilho dispara — modelo, título,
   * uso e catálogo da sessão nova já estão carregados. O agente é o
   * efectivo (`plan` no modo Plan), o mesmo que um envio usaria.
   */
  private statusLineSnapshot(): { payload: ReturnType<typeof buildStatusLinePayload>; cwd: string } {
    const folder = this.baseFolder()
    const cwd = folder?.uri.fsPath ?? ""
    const usage = this.usage.snapshot(
      contextLimitFor(this.catalog?.contextLimits, this.activeModelID ?? this.usageModelID),
    )
    const payload = buildStatusLinePayload({
      model: this.activeModelID ?? this.usageModelID,
      agent: this.effectiveAgentForSend(undefined),
      mode: this.permissionMode,
      sessionID: this.sessionID,
      sessionTitle: this.sessionTitle,
      contextPercent: usage.percent,
      cost: usage.totalCost > 0 ? usage.totalCost : undefined,
      cwd,
      gitBranch: folder ? gitBranchOf(folder.uri.fsPath) : undefined,
    })
    return { payload, cwd }
  }

  /**
   * Pede uma corrida da linha de estado (T70): fim de turno, modelo novo ou
   * sessão mudada. O corredor junta corridas seguidas e nunca bloqueia; sem
   * comando configurado ou em workspace não confiável, a linha esconde-se
   * sem criar o corredor (`hide()` invalida e mata qualquer corrida).
   */
  private requestStatusLine(): void {
    const command = vscode.workspace
      .getConfiguration("opencodeChat.statusLine")
      .get<string>("command", "")
    if (typeof command !== "string" || command.trim() === "" || !vscode.workspace.isTrusted) {
      this.statusLineText = ""
      this.statusLineRunner?.hide()
      this.post({ type: "statusLine", text: "" })
      return
    }
    this.statusLine.trigger()
  }

  /** Repõe a linha conhecida no webview (snapshot ao recriar a vista). */
  private postStatusLine(): void {
    this.post({ type: "statusLine", text: this.statusLineText })
  }

  // ---------- Esforço (variante) por modelo (T41) ----------

  /** Variantes que um modelo oferece, pela escala conhecida; lista vazia se não oferecer nenhuma. */
  private variantsForModel(modelID: string): string[] {
    const option = this.modelOptions().find((m) => m.modelID === modelID)
    return option ? cleanVariants(option.variants) : []
  }

  /**
   * Variante a enviar com um modelo: a guardada para ele quando ainda é
   * oferecida, senão `undefined` (o "Padrão": prompt sem `variant`).
   */
  private variantForModel(modelID: string): string | undefined {
    return resolveVariantForModel(this.effortByModel, modelID, this.variantsForModel(modelID))
  }

  /** Guarda (ou apaga, no "Padrão") a escolha de um modelo no `workspaceState`. */
  private persistEffort(modelID: string, variant: string | undefined): void {
    const next = { ...this.effortByModel }
    if (variant) next[modelID] = variant
    else delete next[modelID]
    this.effortByModel = next
    this.runtime.persistEffortMap(next)
  }

  /**
   * Fixa a variante de um modelo (T41): só uma que ele ofereça (ou o
   * "Padrão", `undefined`); guarda-a e confirma ao webview. Devolve
   * `false` — sem guardar nada — para modelo desconhecido ou variante
   * não oferecida.
   */
  private setEffortVariant(modelID: string, variant: string | undefined): boolean {
    const id = typeof modelID === "string" ? modelID.trim() : ""
    if (!id || !this.modelOptions().some((m) => m.modelID === id)) return false
    const variants = this.variantsForModel(id)
    const chosen = variant === undefined ? undefined : normalizeVariant(variants, variant)
    if (variant !== undefined && chosen === undefined) return false
    this.persistEffort(id, chosen)
    this.postEffortChangedFor(id)
    return true
  }

  /** Escolha da pílula do esforço (`setEffort`): valida e confirma; inválida avisa no chat. */
  private setEffortFromWebview(modelID: string, variant: string | undefined): void {
    if (this.setEffortVariant(modelID, variant)) return
    const variants = this.variantsForModel(typeof modelID === "string" ? modelID.trim() : "")
    this.post({
      type: "error",
      message:
        variants.length > 0
          ? `Esforço desconhecido: ${String(variant ?? "")}. Opções: Padrão, ${variants.join(", ")}.`
          : "Este modelo não tem variantes de esforço.",
    })
  }

  /**
   * `opencodeChat.cycleEffort` (T41): foca o chat e passa à próxima
   * paragem do ciclo do modelo activo (`Padrão` -> variantes -> `Padrão`),
   * guardando por modelo e confirmando com `effortChanged`. Sem variantes
   * nesse modelo, só avisa.
   */
  async cycleEffort(): Promise<void> {
    try {
      await this.focusConversation()
    } catch (err) {
      this.output.appendLine(`[chat] focar a vista para ciclar o esforço falhou: ${errorMessage(err)}`)
    }
    if (this.bridge && !this.catalog) await this.loadProviderCatalog(this.bridge)
    const modelID = this.activeModelID ?? this.modelOptions()[0].modelID
    const variants = this.variantsForModel(modelID)
    if (variants.length === 0) {
      void vscode.window.showInformationMessage("Este modelo não tem variantes de esforço.")
      return
    }
    const next = cycleVariant(variants, this.variantForModel(modelID))
    this.persistEffort(modelID, next)
    this.postEffortChangedFor(modelID)
  }

  /** Esforço de um modelo para o webview (T41): variantes oferecidas e a escolhida (restaurada). */
  private postEffortChangedFor(modelID: string): void {
    const variants = this.variantsForModel(modelID)
    const variant = resolveVariantForModel(this.effortByModel, modelID, variants)
    this.post({
      type: "effortChanged",
      modelID,
      variants,
      ...(variant ? { variant } : {}),
    })
  }

  private initMessage(): ToWebview {
    const list = this.modelOptions()
    return {
      type: "init",
      models: list,
      defaultModelID: list[0].modelID,
      // Agente predefinido da definição (texto livre T52, aparado por
      // `defaultAgentName`): a webview repõe o guardado válido dela e cai
      // para este quando não há nenhum — o activo da conversa chega a
      // seguir em `agentsChanged`.
      defaultAgent: this.defaultAgentValue(),
      mode: this.permissionMode,
    }
  }

  /** Lista completa do menu de slash commands para o webview; falha só fica no canal de saída. */
  async postSlashCommands(): Promise<void> {
    const bridge = this.bridge
    if (!bridge) return
    try {
      const project = await bridge.listCommands()
      if (this.bridge !== bridge) return
      this.post({ type: "slashCommands", commands: slashCommandOptions(project) })
    } catch (err) {
      this.output.appendLine(`[chat] listar comandos falhou: ${errorMessage(err)}`)
    }
  }

  /**
   * Sugestões do menu `@` (`mentionQuery`): o debounce de 150 ms é do webview,
   * por isso aqui só se responde à query pedida. Com a query vazia (logo
   * após o `@`) lista até `EMPTY_MENTION_MAX_FILES` ficheiros do workspace
   * com `vscode.workspace.findFiles`, em vez de chamar o servidor, cujo
   * `find.files` com query vazia devolve `[]` e deixava o menu vazio (T33).
   * A exclusão é explícita (`buildWorkspaceMentionExcludeGlob`): sem ela a
   * API só aplicaria `files.exclude`, que por omissão não cobre
   * `node_modules`, `.git`, `dist`, `out` ou `.vscode-test`, e essas pastas
   * enchiam o menu; as chaves de `search.exclude` a `true` juntam-se ao
   * glob. Os resultados vêm ordenados por profundidade e depois
   * alfabeticamente (`workspaceMentionResults`). Nesse ramo nem é preciso
   * ligação. Com texto, quem procura é o servidor (`find.files`). Sem
   * ligação (ou se a procura falhar) responde com a lista vazia — nunca um
   * erro visível por tecla.
   */
  private async mentionQuery(query: string): Promise<void> {
    const parsed = parseMentionQuery(query)
    // T68: `@browser` e `@browser:<https URL>` são imediatos (sem consulta).
    const browser = parseBrowserMention(foldMentionQuery(query), query, safeExternalUrl)
    if (browser.kind === "browser") {
      this.post({
        type: "mentionResults",
        query,
        files: [],
        items: [{ kind: "browser", label: "@browser", detail: "Abrir um URL com o navegador (Playwright)" }],
      })
      return
    }
    if (browser.kind === "browserUrl") {
      this.post({
        type: "mentionResults",
        query,
        files: [],
        // Item 7: typed `kind: "browser"` with the URL as `value` — the
        // webview tests the kind, never a pt-PT detail string.
        items: [{ kind: "browser", label: browser.url, value: browser.url, detail: "Navegador (Playwright)" }],
      })
      return
    }
    // T58: imediatos e URL não consultam o servidor — a resposta sai já.
    if (parsed.kind === "terminal" || parsed.kind === "problems") {
      this.post({
        type: "mentionResults",
        query,
        files: [],
        items: immediateMentionItems(query),
      })
      return
    }
    if (parsed.kind === "url") {
      this.post({
        type: "mentionResults",
        query,
        files: [],
        items: [{ kind: "file", label: parsed.url, value: parsed.url, detail: "URL" }],
      })
      return
    }
    if (isEmptyMentionQuery(query)) {
      try {
        // T67: numa runtime de worktree, a lista vem da própria worktree
        // (o `findFiles` do workspace não a vê — está fora das pastas).
        const searchExclude = vscode.workspace.getConfiguration("search").get("exclude")
        const exclude = buildWorkspaceMentionExcludeGlob(searchExclude)
        const worktreeRoot = this.runtime.worktreeRoot
        const uris = worktreeRoot
          ? await listWorktreeFiles(worktreeRoot, EMPTY_MENTION_MAX_FILES)
          : await vscode.workspace.findFiles("**/*", exclude, EMPTY_MENTION_MAX_FILES)
        const folders = worktreeRoot ? [worktreeRoot] : (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
        const files = workspaceMentionResults(
          uris.map((u) => u.fsPath),
          folders,
          EMPTY_MENTION_MAX_FILES,
          process.platform,
        )
        const items = mergeMentionItems(
          immediateMentionItems(query),
          files.map((f) => ({ kind: "file" as const, label: f, value: f })),
          [],
        )
        this.post({ type: "mentionResults", query, files: mentionItemsToFiles(items), items })
      } catch (err) {
        this.output.appendLine(`[chat] listar ficheiros do workspace falhou: ${errorMessage(err)}`)
        this.post({ type: "mentionResults", query, files: [], items: immediateMentionItems(query) })
      }
      return
    }
    const bridge = this.bridge
    if (!bridge) {
      this.post({ type: "mentionResults", query, files: [], items: immediateMentionItems(query) })
      return
    }
    try {
      const [filesFolders, symbols] = await Promise.all([
        bridge.findFilesAndFolders
          ? bridge.findFilesAndFolders(query)
          : bridge.findFiles(query).then((files) => toFileFolderMentionItems(files)),
        this.searchSymbols(query),
      ])
      if (this.bridge !== bridge) return
      const items = mergeMentionItems(immediateMentionItems(query), filesFolders, symbols)
      this.post({ type: "mentionResults", query, files: mentionItemsToFiles(items), items })
    } catch (err) {
      this.output.appendLine(`[chat] procurar ficheiros falhou: ${errorMessage(err)}`)
      if (this.bridge === bridge)
        this.post({ type: "mentionResults", query, files: [], items: immediateMentionItems(query) })
    }
  }

  /**
   * Resposta manual a uma permissão (`permissionReply`, T33): valida a
   * ligação e que a sessão respondida é a activa (`validatePermissionReply`
   * em `core/permissions.ts`). Em qualquer falha — sem ligação, outra
   * sessão ou erro ao enviar ao servidor — avisa o webview com
   * `permissionFailed`, que volta a activar os botões do cartão (o clique
   * desactivou-os e a remoção do cartão depende do `permission.replied`,
   * que em falha nunca chega) e mostra o erro; o pedido fica pendente para
   * nova tentativa. Em sucesso nada se resolve aqui: o cartão sai pelo
   * evento `permissionResolved`, como antes.
   */
  private async permissionReply(
    sessionID: string,
    permissionID: string,
    response: "once" | "always" | "reject",
  ): Promise<void> {
    const bridge = this.bridge
    const fromSubagent =
      typeof sessionID === "string" && this.runtime.ancestry.isDescendantOf(sessionID, this.sessionID)
    const invalid = validatePermissionReply({
      activeSessionID: this.sessionID,
      hasBridge: bridge !== undefined,
      sessionID,
      permissionID,
      fromSubagent,
    })
    if (invalid) {
      this.failPermissionReply(permissionID, invalid)
      return
    }
    // "Permitir sempre" (no pai ou num subagente) passa a valer para os
    // subagentes desta conversa: herança das permissões do pai.
    const request = this.pending.get(permissionID)
    if (response === "always" && request && this.sessionID) {
      this.grantAlways(this.sessionID, request)
    }
    // T62: a resposta manual começa agora — um hook PreToolUse a correr para
    // este pedido não pode responder também (o cartão foi postado outra vez).
    this.manualReplied.add(permissionID)
    try {
      await bridge?.replyPermission(sessionID, permissionID, response)
    } catch (err) {
      const message = `Não foi possível responder ao pedido de permissão: ${errorMessage(err)}`
      this.output.appendLine(`[chat] responder à permissão ${permissionID} falhou: ${errorMessage(err)}`)
      this.manualReplied.delete(permissionID)
      this.failPermissionReply(permissionID, message)
    }
  }

  /** Avisa o webview de que responder a uma permissão falhou: reactivar o cartão e mostrar o erro (T33). */
  private failPermissionReply(permissionID: string, message: string): void {
    this.post({ type: "permissionFailed", permissionID, message })
  }

  /**
   * Shared "always" grant passed to subagents (D4): what the server
   * stores with "always" is `always`; without it, the requested
   * patterns. Both `permissionReply` (the card) and the "always in this
   * project" path go through here so subagents inherit the same way.
   */
  private grantAlways(ownerSessionID: string, request: PermissionRequest): void {
    const granted = request.always?.length ? request.always : (request.patterns ?? [])
    this.runtime.grants.grant(ownerSessionID, request.type, granted)
  }

  /**
   * "Sempre neste projeto" (T65): the webview sent only the ids. Type and
   * patterns come from this controller's own pending request (`always`,
   * else `patterns`); the exact rules are shown in a modal and only a
   * confirmation writes them to the project `opencode.json` (via
   * `updateProjectConfig`), after which the running session is answered
   * `always`. Cancelling leaves the card active — `permissionFailed`
   * re-enables the buttons without an error message. A failed write
   * answers nothing and leaves the card active. For a subagent the
   * rule is the same. (D points: every weakened deny is named — the
   * pure `applyPermissionRules` collects them all — and the whole
   * check runs again inside the write, refusing any that the modal did
   * not name; the bridge/session/request identity is re-checked after
   * the modal, before writing and before answering; rules already
   * present and already last match are a success without a write.)
   */
  private async permissionAlwaysProject(sessionID: string, permissionID: string): Promise<void> {
    const bridge = this.bridge
    // D2: the OWNER is the conversation session, captured BEFORE the
    // modal. For a subagent request `sessionID` is the child session, so
    // comparing `this.sessionID !== sessionID` after the click would
    // always fail: nothing written, nothing answered, buttons stuck
    // disabled. Validate like `permissionReply` (fromSubagent), grant
    // to the owner, and answer the CHILD session.
    const owner = this.sessionID
    const request = typeof permissionID === "string" ? this.pending.get(permissionID) : undefined
    const folder = vscode.workspace.workspaceFolders?.[0]
    const fromSubagent =
      typeof sessionID === "string" && this.runtime.ancestry.isDescendantOf(sessionID, owner)
    const invalid = validatePermissionReply({
      activeSessionID: owner,
      hasBridge: bridge !== undefined,
      sessionID,
      permissionID,
      fromSubagent,
    })
    if (invalid) {
      this.failPermissionReply(permissionID, invalid)
      return
    }
    if (!folder || !request || request.sessionID !== sessionID) {
      this.failPermissionReply(
        permissionID,
        "Este pedido de permissão já não está pendente: não foi possível guardar a regra no projeto.",
      )
      return
    }
    const patterns = (request.always?.length ? request.always : (request.patterns ?? [])).filter(
      (p) => typeof p === "string" && p.trim() !== "",
    )
    if (patterns.length === 0) {
      this.failPermissionReply(permissionID, "Este pedido não tem padrões para guardar como regra do projeto.")
      return
    }
    const tool = request.type
    const rulesToAdd = patterns.map((pattern) => ({ tool, pattern, action: "allow" }))
    // Read the fresh config first so the modal names the exact rules and
    // every weakened deny — the write itself re-checks inside the
    // change. Only "file not found" counts as an empty config; any
    // other read error leaves the card active with an error. If only
    // `opencode.jsonc` exists, refuse BEFORE the modal.
    let fresh: Record<string, unknown> | undefined
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, "opencode.json"))
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)
      fresh = text.trim() === "" ? {} : parseProjectConfig(text)
    } catch (err) {
      if (!isFileNotFoundError(err)) {
        this.failPermissionReply(
          permissionID,
          "Não foi possível ler o opencode.json do projeto: não foi possível guardar a regra.",
        )
        return
      }
      try {
        await vscode.workspace.fs.stat(vscode.Uri.joinPath(folder.uri, "opencode.jsonc"))
        this.failPermissionReply(permissionID, PROJECT_CONFIG_JSONC_ONLY_MESSAGE)
        return
      } catch {
        fresh = {}
      }
    }
    if (fresh === undefined) {
      this.failPermissionReply(
        permissionID,
        "O opencode.json do projeto não é JSON válido: não foi possível guardar a regra.",
      )
      return
    }
    // Every weakened deny across ALL patterns, each named once (D1).
    const preview = applyPermissionRules(fresh, rulesToAdd)
    if (preview.kind === "error") {
      this.failPermissionReply(permissionID, preview.message)
      return
    }
    const conflicts = preview.denies
    const ruleLines = patterns.map((p) => `"${tool}" → "${p}" = permitir (allow)`)
    const detail = [
      "Estas regras vão ser escritas no opencode.json do projeto:",
      ...ruleLines.map((l) => `  ${l}`),
      ...conflicts.map((c) =>
        c.kind === "replaced"
          ? `Atenção: isto SUBSTITUI a regra existente "${c.deny.tool}" → "${c.deny.pattern}" (negar) — a regra «negar» desaparece.`
          : `Atenção: isto faz a regra existente "${c.deny.tool}" → "${c.deny.pattern}" (negar) perder o efeito, no todo ou em parte.`,
      ),
      "",
      "Depois de guardar, esta sessão responde automaticamente «always» a pedidos iguais. Reinicia o servidor para as regras novas valerem para o agente.",
    ].join("\n")
    const choice = await showModal(
      "Guardar permissões sempre neste projeto?",
      { modal: true, detail },
      "Guardar e permitir sempre",
      "Cancelar",
    )
    if (choice !== "Guardar e permitir sempre") {
      // Cancel: card stays active, no error shown (empty message).
      this.failPermissionReply(permissionID, "")
      return
    }
    // After the modal the bridge, OWNER session and pending request
    // must be the same objects; if the request is gone, write nothing
    // and answer nothing — but when this conversation still owns a
    // pending request, re-enable its card (D2: `failPermissionReply`)
    // instead of leaving the buttons disabled forever.
    if (
      this.bridge !== bridge ||
      this.sessionID !== owner ||
      this.pending.get(permissionID) !== request
    ) {
      if (this.pending.get(permissionID) !== undefined) {
        this.failPermissionReply(permissionID, "")
      }
      return
    }
    // Write through the shared project-config updater; the conflict
    // check runs again inside the change against the freshest config
    // and refuses any weakened deny the modal did not name (D1). Rules
    // that already exist and are already the last match write nothing
    // and still answer "always" — success, not a refusal (D3).
    let unnamedInside = false
    let alreadyInside = false
    const written = await updateProjectConfig(folder.uri, (config) => {
      const applied = applyPermissionRules(config, rulesToAdd)
      if (applied.kind === "error") return undefined
      const unnamed = applied.denies.filter(
        (d) =>
          !conflicts.some(
            (c) => c.deny.tool === d.deny.tool && c.deny.pattern === d.deny.pattern && c.deny.action === d.deny.action,
          ),
      )
      if (unnamed.length > 0) {
        unnamedInside = true
        return undefined
      }
      if (applied.kind === "unchanged") {
        alreadyInside = true
        return undefined
      }
      return applied.config
    })
    // Re-check identity before answering (D2): if the request is gone
    // (resolved elsewhere, session switched, bridge replaced), answer
    // nothing — but re-enable a still-pending card in this conversation.
    if (
      this.bridge !== bridge ||
      this.sessionID !== owner ||
      this.pending.get(permissionID) !== request
    ) {
      if (this.pending.get(permissionID) !== undefined) {
        this.failPermissionReply(permissionID, "")
      }
      return
    }
    // Only a real write — or rules already present as the last match —
    // may proceed to answer `always`; everything else re-enables the
    // card with nothing answered.
    if (written.kind !== "written" && !alreadyInside) {
      if (written.kind === "error") {
        this.failPermissionReply(permissionID, written.message)
      } else if (written.kind === "readError") {
        this.failPermissionReply(
          permissionID,
          "Não foi possível ler o opencode.json do projeto: não foi possível guardar a regra.",
        )
      } else if (unnamedInside) {
        this.failPermissionReply(
          permissionID,
          "Uma destas regras faz perder o efeito a uma regra «negar» existente que não foi nomeada: nada foi guardado.",
        )
      } else {
        this.failPermissionReply(permissionID, "Não foi possível guardar a regra no projeto.")
      }
      return
    }
    if (written.kind === "written") {
      this.output.appendLine(
        `[chat] regra de projeto guardada: ${tool} -> ${patterns.join(", ")} (allow)`,
      )
    }
    // Subagents inherit the grant exactly like the card's "always" (D4):
    // the grant is keyed by the OWNER session, like `permissionReply`.
    this.grantAlways(owner as string, request)
    // Reply `always` for the running session (the CHILD, for a subagent
    // request); if that fails the card is re-enabled by the webview
    // handler and nothing else is answered.
    this.manualReplied.add(permissionID)
    try {
      await bridge?.replyPermission(sessionID, permissionID, "always")
    } catch (err) {
      this.manualReplied.delete(permissionID)
      this.failPermissionReply(
        permissionID,
        `Não foi possível responder ao pedido de permissão: ${errorMessage(err)}`,
      )
      return
    }
    if (written.kind === "written") {
      void offerRestartAfterConfigWrite(
        "Regras de permissão guardadas no opencode.json do projeto.",
        () => this.runtime.restart(),
      )
    }
  }

  /**
   * `/permissions` editor (T65): QuickPick over the project `opencode.json`
   * `permission` key (style of `showMcpPanel`), via the shared
   * `updateProjectConfig`. When only `opencode.jsonc` exists, explains
   * that it is not supported and changes nothing. An `allow` for `bash`
   * or `*` with pattern `*` needs a modal warning; an `allow` winning
   * over an overlapping `deny` needs a modal naming the deny rule.
   */
  private async showPermissionsPanel(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]
    if (!folder) {
      this.post({ type: "error", message: "Abre uma pasta do projeto primeiro." })
      return
    }
    let config: Record<string, unknown> | undefined
    let jsoncOnly = false
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, "opencode.json"))
      // Empty file counts as `{}` (the shared updater's rule); only a
      // non-empty invalid JSON is an error here.
      const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes)
      config = text.trim() === "" ? {} : parseProjectConfig(text)
    } catch {
      try {
        await vscode.workspace.fs.stat(vscode.Uri.joinPath(folder.uri, "opencode.jsonc"))
        jsoncOnly = true
      } catch {
        config = {}
      }
    }
    if (jsoncOnly) {
      this.post({
        type: "error",
        message:
          "Existe um opencode.jsonc nesta pasta, mas não um opencode.json. O editor de permissões só escreve no opencode.json: cria esse ficheiro (vazio ou {}) ou converte o .jsonc primeiro.",
      })
      return
    }
    if (config === undefined) {
      this.post({
        type: "error",
        message:
          "O opencode.json do projeto não é JSON válido (comentários não são aceites aqui). Corrige-o e tenta outra vez.",
      })
      return
    }
    const rows = listPermissionRules(config)
    type PermItem = vscode.QuickPickItem & { index?: number; add?: boolean }
    const items: PermItem[] = rows.map((row, index) => ({
      label: `${row.tool} → ${row.pattern}`,
      description: permissionActionLabel(row.action),
      detail: `regra ${index + 1} de ${rows.length} (Enter edita, botão apaga)`,
      index,
      buttons: [
        {
          iconPath: new vscode.ThemeIcon("trash"),
          tooltip: "Apagar regra",
        } as vscode.QuickInputButton,
      ],
    }))
    items.push({
      label: "$(add) Adicionar regra…",
      description: "ferramenta, padrão e ação (allow/ask/deny)",
      add: true,
    })
    const picker = vscode.window.createQuickPick<PermItem>()
    picker.title = "Permissões do projeto (opencode.json)"
    picker.placeholder = "Regras atuais · a última que casa ganha"
    picker.items = items
    picker.onDidAccept(() => {
      const selected = picker.selectedItems[0]
      picker.hide()
      if (!selected) return
      if (selected.add) void this.permissionRuleForm("add")
      else if (selected.index !== undefined) {
        const row = rows[selected.index]
        void this.permissionRuleForm(
          "edit",
          selected.index,
          row ? { tool: row.tool, pattern: row.pattern, action: String(row.action) } : undefined,
        )
      }
    })
    picker.onDidTriggerItemButton((ev) => {
      const idx = ev.item.index
      picker.hide()
      if (idx === undefined) return
      const row = rows[idx]
      void this.deletePermissionRuleInteractive(
        idx,
        row ? { tool: row.tool, pattern: row.pattern, action: String(row.action) } : undefined,
      )
    })
    picker.onDidHide(() => picker.dispose())
    picker.show()
  }

  /** Add/edit form of `/permissions` (T65): tool, pattern, action; broad allows warn modally. */
  private async permissionRuleForm(
    mode: "add" | "edit",
    index?: number,
    expected?: ExpectedPermissionRule,
  ): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]
    if (!folder) return
    let current: PermissionRuleRow | undefined
    if (mode === "edit" && index !== undefined) {
      // The expected row (tool/pattern/action seen in the dialog) is the
      // identity check: re-reading here only prefills, and the write
      // re-checks expected-vs-fresh at the SAME index (review E point 6).
      try {
        const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, "opencode.json"))
        const cfg = parseProjectConfig(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes))
        current = cfg ? listPermissionRules(cfg)[index] : undefined
      } catch {
        current = undefined
      }
      if (!current) {
        this.post({
          type: "error",
          message: "Essa regra já não existe (o ficheiro pode ter mudado). Abre outra vez o editor de permissões.",
        })
        return
      }
    }
    const tool = await vscode.window.showInputBox({
      title: mode === "add" ? "Adicionar regra de permissão" : "Editar regra de permissão",
      prompt: "Ferramenta (ex.: edit, bash, webfetch ou *)",
      value: current?.tool ?? "",
      validateInput: (v) => validatePermissionRuleInput(v, current?.pattern ?? "*", current?.action ?? "ask"),
    })
    if (tool === undefined) return
    const pattern = await vscode.window.showInputBox({
      title: mode === "add" ? "Adicionar regra de permissão" : "Editar regra de permissão",
      prompt: "Padrão (ex.: *, src/**, git push *)",
      value: current?.pattern ?? "*",
      validateInput: (v) => validatePermissionRuleInput(tool.trim(), v, current?.action ?? "ask"),
    })
    if (pattern === undefined) return
    const actionPick = await vscode.window.showQuickPick(
      [
        { label: "permitir (allow)", action: "allow" },
        { label: "perguntar (ask)", action: "ask" },
        { label: "negar (deny)", action: "deny" },
      ].map((a) => ({ ...a, description: String(a.action) === current?.action ? "atual" : undefined })),
      { title: "Ação da regra", placeHolder: "Escolhe a ação" },
    )
    if (!actionPick) return
    const action = actionPick.action
    const invalid = validatePermissionRuleInput(tool, pattern, action)
    if (invalid) {
      this.post({ type: "error", message: invalid })
      return
    }
    // Broad allows and deny-overrides need an explicit modal.
    const broadAllow =
      action === "allow" &&
      (tool.trim().toLowerCase() === "*" || tool.trim().toLowerCase() === "bash") &&
      pattern.trim() === "*"
    if (broadAllow) {
      const warned = await showModal(
        `Permitir tudo (${tool.trim()} → *) sem perguntar? Isto aprova automaticamente todos os pedidos "${tool.trim()}".`,
        "Permitir tudo",
        "Cancelar",
      )
      if (warned !== "Permitir tudo") return
    }
    // Saving an unchanged rule is a silent no-op (review E point 8).
    if (
      mode === "edit" &&
      current !== undefined &&
      tool.trim() === current.tool &&
      pattern.trim() === current.pattern &&
      action === current.action
    ) {
      return
    }
    let conflictDenies: WeakenedDeny[] = []
    let editError: string | undefined
    const attemptWrite = (config: Record<string, unknown>) => {
      if (mode === "edit" && index !== undefined) {
        const edited = editPermissionRule(config, index, tool, pattern, action, expected)
        if (edited.kind === "error") editError = edited.message
        if (edited.kind === "conflict") conflictDenies = [...edited.denies]
        return edited.kind === "error" ? undefined : edited.config
      }
      const added = addPermissionRule(config, tool, pattern, action)
      if (added.kind === "error") editError = added.message
      if (added.kind === "conflict") conflictDenies = [...added.denies]
      return added.kind === "error" ? undefined : added.config
    }
    // First try writes NOTHING when a deny would be overridden: the
    // change records ALL of them and the modal names them all.
    let conflictSeen = false
    const result = await updateProjectConfig(folder.uri, (config) => {
      const attempted = attemptWrite(config)
      if (conflictDenies.length > 0) {
        conflictSeen = true
        return undefined
      }
      return attempted
    })
    if (conflictSeen) {
      const names = conflictDenies
        .map(
          (d) =>
            d.kind === "replaced"
              ? `"${d.deny.tool}" → "${d.deny.pattern}" (negar) — será SUBSTITUÍDA e desaparece`
              : `"${d.deny.tool}" → "${d.deny.pattern}" (negar) — perde o efeito, no todo ou em parte`,
        )
        .join("\n")
      const actionLabel = action === "allow" ? "permitir" : action === "ask" ? "perguntar" : "negar"
      const confirmed = await showModal(
        `Esta regra "${actionLabel}" afeta estas regras existentes (negar):\n${names}\nGuardar na mesma?`,
        "Guardar na mesma",
        "Cancelar",
      )
      if (confirmed !== "Guardar na mesma") return
      // The retry writes only when every weakened deny was named in
      // the modal: a deny the modal did not name refuses the write.
      let retryUnnamed = false
      const retry = await updateProjectConfig(folder.uri, (config) => {
        const attempt =
          mode === "edit" && index !== undefined
            ? editPermissionRule(config, index, tool, pattern, action, expected)
            : addPermissionRule(config, tool, pattern, action)
        if (attempt.kind === "error") {
          editError = attempt.message
          return undefined
        }
        if (attempt.kind === "conflict") {
          const unnamed = attempt.denies.filter(
            (d) =>
              !conflictDenies.some(
                (c) =>
                  c.deny.tool === d.deny.tool &&
                  c.deny.pattern === d.deny.pattern &&
                  c.deny.action === d.deny.action,
              ),
          )
          if (unnamed.length > 0) {
            retryUnnamed = true
            return undefined
          }
        }
        return attempt.config
      })
      // Only a real write offers the restart: `noop` means the retry
      // refused (index moved, uneditable shape, …) and nothing was saved.
      if (retry.kind === "written") {
        void offerRestartAfterConfigWrite(
          "Regra de permissão guardada no opencode.json do projeto.",
          () => this.runtime.restart(),
        )
      } else if (retry.kind === "error") {
        this.post({ type: "error", message: retry.message })
      } else if (retry.kind === "readError") {
        this.post({ type: "error", message: "Não foi possível ler o opencode.json do projeto." })
      } else if (retryUnnamed) {
        this.post({
          type: "error",
          message:
            "Uma regra existente (negar) perderia o efeito e não foi nomeada: nada foi guardado. Abre outra vez o editor de permissões.",
        })
      } else {
        this.post({ type: "error", message: "A regra não foi guardada. Abre outra vez o editor de permissões." })
      }
      return
    }
    if (result.kind === "written") {
      void offerRestartAfterConfigWrite(
        "Regra de permissão guardada no opencode.json do projeto.",
        () => this.runtime.restart(),
      )
    } else if (result.kind === "error") {
      this.post({ type: "error", message: result.message })
    } else if (result.kind === "readError") {
      this.post({ type: "error", message: "Não foi possível ler o opencode.json do projeto." })
    } else if (result.kind === "noop") {
      this.post({
        type: "error",
        message: editError ?? "A regra não foi guardada. Abre outra vez o editor de permissões.",
      })
    }
  }

  /** Delete flow of `/permissions` (T65): modal confirmation naming the rule. */
  private async deletePermissionRuleInteractive(
    index: number,
    expected?: ExpectedPermissionRule,
  ): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]
    if (!folder) return
    let row: PermissionRuleRow | undefined
    try {
      const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(folder.uri, "opencode.json"))
      const cfg = parseProjectConfig(new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes))
      row = cfg ? listPermissionRules(cfg)[index] : undefined
    } catch {
      row = undefined
    }
    if (!row) {
      this.post({
        type: "error",
        message: "Essa regra já não existe (o ficheiro pode ter mudado). Abre outra vez o editor de permissões.",
      })
      return
    }
    const confirmed = await showModal(
      `Apagar a regra "${row.tool}" → "${row.pattern}" (${permissionActionLabel(row.action)}) do opencode.json?`,
      "Apagar regra",
      "Cancelar",
    )
    if (confirmed !== "Apagar regra") return
    const result = await updateProjectConfig(folder.uri, (config) => {
      const deleted = deletePermissionRule(config, index, expected)
      return deleted.kind === "ok" ? deleted.config : undefined
    })
    if (result.kind === "written") {
      void offerRestartAfterConfigWrite(
        "Regra de permissão apagada do opencode.json do projeto.",
        () => this.runtime.restart(),
      )
    } else if (result.kind === "error") {
      this.post({ type: "error", message: result.message })
    }
    void this.showPermissionsPanel()
  }

  /**
   * Resposta do cartão a uma pergunta do agente: valida contra o pedido
   * (`validateQuestionAnswers`) e envia a `POST /question/{id}/reply`. Em
   * sucesso o cartão fecha pelo `questionResolved` do servidor; em falha o
   * webview recebe `questionFailed` e reactiva o cartão.
   */
  private async questionReply(questionID: string, answers: unknown): Promise<void> {
    const request = typeof questionID === "string" ? this.questions.get(questionID) : undefined
    const bridge = this.bridge
    if (!request) return this.failQuestion(questionID, "Esta pergunta já não está à espera de resposta.")
    if (!bridge?.replyQuestion) return this.failQuestion(questionID, "Sem ligação ao servidor do OpenCode.")
    const checked = validateQuestionAnswers(request, answers)
    if ("error" in checked) return this.failQuestion(questionID, checked.error)
    try {
      await bridge.replyQuestion(questionID, checked.answers)
    } catch (err) {
      this.output.appendLine(`[chat] responder à pergunta ${questionID} falhou: ${errorMessage(err)}`)
      this.failQuestion(questionID, errorMessage(err))
    }
  }

  /** "Ignorar" no cartão: `POST /question/{id}/reject`; a tool termina em erro e o agente pára a volta. */
  private async questionReject(questionID: string): Promise<void> {
    const bridge = this.bridge
    if (typeof questionID !== "string" || !this.questions.has(questionID)) {
      return this.failQuestion(questionID, "Esta pergunta já não está à espera de resposta.")
    }
    if (!bridge?.rejectQuestion) return this.failQuestion(questionID, "Sem ligação ao servidor do OpenCode.")
    try {
      await bridge.rejectQuestion(questionID)
    } catch (err) {
      this.output.appendLine(`[chat] ignorar a pergunta ${questionID} falhou: ${errorMessage(err)}`)
      this.failQuestion(questionID, errorMessage(err))
    }
  }

  private failQuestion(questionID: string, message: string): void {
    this.post({ type: "questionFailed", questionID: String(questionID), message })
  }

  /** Perguntas abertas desta conversa (encaminhamento das resoluções, como as permissões). */
  pendingQuestionIDs(): string[] {
    return [...this.questions.keys()]
  }

  /** A pergunta pertence à sessão activa ou a um subagente dela? */
  private ownsQuestion(request: QuestionRequest): boolean {
    const sid = this.sessionID
    if (!sid) return false
    return request.sessionID === sid || this.runtime.ancestry.isDescendantOf(request.sessionID, sid)
  }

  /** Mostra uma pergunta nova (da sessão activa ou de um subagente encaminhado pelo runtime). */
  private offerQuestion(request: QuestionRequest): void {
    if (this.questions.has(request.id) || !this.ownsQuestion(request)) return
    // Como no Claude Code, os subagentes não perguntam ao utilizador: a
    // config do servidor já lhes nega a tool (`withSubagentQuestionDeny`);
    // se uma pergunta de subagente chegar na mesma (subagente próprio ou
    // config do utilizador), é recusada logo e nunca aparece.
    if (isSubagentQuestion(request, this.sessionID)) {
      void this.rejectSubagentQuestion(request)
      return
    }
    this.questions.set(request.id, request)
    this.noteQuestionEvent(`shown:${request.id}${request.subagent ? `:subagent=${request.subagent}` : ""}`)
    this.post({ type: "question", request })
    this.notifyQuestion(request)
  }

  /** Pergunta de um subagente desta conversa (encaminhada pelo runtime, com o título dele). */
  onSubagentQuestion(request: QuestionRequest): void {
    this.offerQuestion(request)
  }

  /** Recusa sem cartão a pergunta de um subagente (uma vez por id). */
  private async rejectSubagentQuestion(request: QuestionRequest): Promise<void> {
    if (this.autoRejectedQuestions.has(request.id)) return
    this.autoRejectedQuestions.add(request.id)
    this.noteQuestionEvent(`subagent-rejected:${request.id}`)
    this.output.appendLine(
      `[chat] pergunta do subagente ${request.subagent ?? request.sessionID} recusada: os subagentes não perguntam ao utilizador (${request.id})`,
    )
    try {
      await this.bridge?.rejectQuestion?.(request.id)
    } catch (err) {
      this.output.appendLine(`[chat] recusar a pergunta do subagente falhou: ${errorMessage(err)}`)
    }
  }

  /**
   * Com o chat escondido, a pergunta não se vê e o agente fica parado:
   * avisa com uma notificação que abre a conversa (como o Copilot e o
   * Claude Code chamam a atenção quando esperam pelo utilizador).
   */
  private notifyQuestion(request: QuestionRequest): void {
    // Cartão no ecrã: webview pronto e anfitrião visível (um webview
    // escondido continua "pronto" por causa do `retainContextWhenHidden`).
    if (this.webview && this.webviewReady && (this.hostVisible?.() ?? true)) return
    const first = request.questions[0]?.question ?? "O agente tem uma pergunta."
    const who = request.subagent ? `Subagente ${request.subagent}: ` : ""
    this.noteQuestionEvent(`notified:${request.id}`)
    void vscode.window.showInformationMessage(`${who}${first}`, "Responder").then((choice) => {
      if (choice === "Responder") void this.focusConversation()
    })
  }

  /** Últimos eventos de perguntas desta conversa (só para os testes de integração). */
  private readonly questionEvents: string[] = []
  private noteQuestionEvent(entry: string): void {
    this.questionEvents.push(entry)
    if (this.questionEvents.length > 50) this.questionEvents.shift()
  }

  /** Fotografia das perguntas (só testes de integração): abertas, eventos e estado do webview. */
  testQuestionState(): {
    open: QuestionRequest[]
    events: string[]
    webviewReady: boolean
    visible: boolean
  } {
    return {
      open: [...this.questions.values()],
      events: [...this.questionEvents],
      webviewReady: this.webview !== undefined && this.webviewReady,
      visible: this.hostVisible?.() ?? true,
    }
  }

  /** Mensagem como se viesse do webview (só testes de integração). */
  testWebviewMessage(msg: FromWebview): Promise<void> {
    return this.onMessage(msg)
  }

  /**
   * Injects a permission request as if the server had just sent it (T65,
   * integration builds only): the request goes through `pending` and the
   * normal `offerPermission` path (hook > grant/autoReply > classifier >
   * card), so suites can drive auto mode without a real turn. Missing
   * ids are filled from the active session so a minimal `{type, …}`
   * fixture works too.
   */
  testInjectPermission(request: {
    id?: string
    sessionID?: string
    type?: string
    title?: string
    detail?: string
    patterns?: string[]
    always?: string[]
    command?: string
    filepath?: string
  }): { id: string; sessionID: string } {
    const full: PermissionRequest = {
      id: typeof request.id === "string" && request.id !== "" ? request.id : `test-${randomUUID()}`,
      sessionID:
        typeof request.sessionID === "string" && request.sessionID !== ""
          ? request.sessionID
          : (this.sessionID ?? ""),
      type: typeof request.type === "string" && request.type !== "" ? request.type : "edit",
      title:
        typeof request.title === "string" && request.title !== ""
          ? request.title
          : (request.type ?? "edit"),
      ...(request.detail ? { detail: request.detail } : {}),
      ...(request.patterns && request.patterns.length > 0 ? { patterns: request.patterns } : {}),
      ...(request.always && request.always.length > 0 ? { always: request.always } : {}),
      ...(request.command ? { command: request.command } : {}),
      ...(request.filepath ? { filepath: request.filepath } : {}),
    }
    const isSubagent = full.sessionID !== this.sessionID
    if (isSubagent) {
      this.pending.add(full, true)
      this.onSubagentPermission(full)
    } else {
      this.pending.add(full)
      this.offerPermission(full)
    }
    return { id: full.id, sessionID: full.sessionID }
  }

  /**
   * Espera (limitada) até esta conversa ter uma sessão activa (T60, comandos
   * de teste): uma quick chat acabada de abrir ainda está a ligar.
   */
  async testWaitForSessionID(timeoutMs = 30_000): Promise<string> {
    const started = Date.now()
    while (Date.now() - started < timeoutMs) {
      if (this.activeSessionID) return this.activeSessionID
      await this.ensureConnected()
      if (this.activeSessionID) return this.activeSessionID
      await sleep(100)
    }
    throw new Error("A conversa não ganhou sessão a tempo (ver o canal de saída do OpenCode).")
  }

  /** Ids e títulos das sessões do servidor (só testes de integração, T60). */
  async testServerSessions(): Promise<Array<{ id: string; title: string }>> {
    await this.ensureConnected()
    if (!this.bridge) throw new Error("Sem ligação ao servidor OpenCode.")
    const sessions = await this.bridge.listSessions()
    return sessions.map((s) => ({ id: s.id, title: s.title }))
  }

  // ----- T62: hooks do ciclo de vida -----

  /** Linha de aviso (`noticeRow`): posta no chat e registada no canal de saída. */
  private postNotice(level: "info" | "warning", text: string): void {
    this.hookNotices.push({ level, text })
    if (this.hookNotices.length > 50) this.hookNotices.shift()
    this.output.appendLine(`[chat] ${text}`)
    this.post({ type: "noticeRow", level, text })
  }

  /** Últimas linhas de aviso desta conversa (só testes de integração, T62). */
  testNotices(): { level: "info" | "warning"; text: string }[] {
    return this.hookNotices.map((n) => ({ ...n }))
  }

  /** Painel `/hooks` (T62): delega no corredor partilhado. */
  private async showHooksPanel(): Promise<void> {
    await this.runtime.hookRunner.showHooksPanel()
  }

  /**
   * Hooks `UserPromptSubmit` (+ `SessionStart` numa sessão nova) de um envio
   * (T62): devolve o contexto sintético a anexar (chips, contexto, texto),
   * `undefined` para enviar sem contexto, ou `"blocked"` quando um
   * `UserPromptSubmit` sai com código 2 (nada é enviado). Um `SessionStart`
   * com código 2 é só um aviso — nunca bloqueia. Qualquer outra dúvida
   * (erro, timeout) avisa e envia sem contexto. Nunca corre para `!` shell,
   * slash do servidor nem prompts do próprio `Stop`.
   *
   * A ligação já foi garantida por `send` (com a sessão). O histórico só se
   * lê aqui dentro, depois de `canRun()` e só quando a sessão ainda não
   * correu `SessionStart` — um projeto sem hooks não paga a leitura em cada
   * mensagem; se a leitura falhar, a sessão conta como tendo mensagens (o
   * `SessionStart` não corre). Uma vez corrido o `SessionStart`, a sessão
   * fica sempre marcada e o contexto (mesmo vazio, mesmo com o prompt
   * bloqueado) fica em `hookSessionContext`, de onde só sai na entrega ou no
   * enfileiramento (`consumeSessionHookContext`). A interpretação é pura:
   * `interpretSubmitHooks` em `src/core/hooks.ts`.
   */
  private async runSubmitHooks(text: string): Promise<string | undefined | "blocked"> {
    if (this.disposed) return undefined
    const bridge = this.bridge
    const sid = this.sessionID
    const cwd = this.runtime.hookRunner.workspaceRoot()
    if (!bridge || !sid || !cwd) return undefined
    if (!(await this.runtime.hookRunner.canRun())) return undefined
    const runner = this.runtime.hookRunner
    const prompt = text ?? ""
    const needsSessionStart = !this.hookSessionStarted.has(sid)
    let sessionHasMessages = false
    if (needsSessionStart) {
      try {
        sessionHasMessages = (await bridge.history(sid)).length > 0
      } catch {
        // Leitura falhou: conta como tendo mensagens, o SessionStart não corre.
        sessionHasMessages = true
      }
      if (this.disposed) return undefined
    }
    const isNewSession = needsSessionStart && !sessionHasMessages
    const sessionExecutions = isNewSession
      ? await runner.runEvent("SessionStart", { hook_event_name: "SessionStart", session_id: sid, cwd })
      : []
    let submitExecutions: Awaited<ReturnType<typeof runner.runEvent>> = []
    try {
      submitExecutions = await runner.runEvent("UserPromptSubmit", {
        hook_event_name: "UserPromptSubmit",
        session_id: sid,
        cwd,
        prompt,
      })
    } catch (err) {
      this.output.appendLine(`[chat] hook UserPromptSubmit falhou: ${errorMessage(err)}`)
      submitExecutions = []
    }
    if (this.disposed) return undefined
    const outcomes = (execs: typeof sessionExecutions) =>
      execs.map((e) => ({
        exitCode: e.result.exitCode,
        stdout: e.result.stdout,
        stderr: e.result.stderr,
        timedOut: e.result.timedOut,
        failed: e.result.failed,
        truncated: e.result.truncated,
      }))
    const interpreted = interpretSubmitHooks({
      sessionExecutions: outcomes(sessionExecutions),
      submitExecutions: outcomes(submitExecutions),
    })
    const sessionCtx = interpreted.sessionContext
    if (isNewSession) {
      // O SessionStart correu: a sessão fica sempre marcada, com o contexto
      // (mesmo vazio ou com o prompt bloqueado) no guardado — nunca corre
      // outra vez, e o contexto sai só na entrega/enfileiramento.
      this.hookSessionStarted.add(sid)
      const previous = this.hookSessionContext.get(sid)
      this.hookSessionContext.set(sid, previous ? `${previous}\n\n${sessionCtx}` : sessionCtx)
    }
    if (interpreted.blocked) {
      if (interpreted.blockMessage) this.postNotice("warning", interpreted.blockMessage)
      else this.postNotice("warning", "Mensagem bloqueada por um hook.")
      return "blocked"
    }
    if (interpreted.warned) {
      this.postNotice("warning", "Um hook falhou: a mensagem segue sem o contexto dele.")
    }
    // O contexto da sessão vem só do guardado (inclui o deste envio, que
    // acabou de ser guardado acima); nunca das execuções directas.
    const pendingSessionCtx = this.hookSessionContext.get(sid)
    const all = [pendingSessionCtx ?? "", interpreted.submitContext].filter((c) => c.trim() !== "")
    const combined = all.length > 0 ? all.join("\n\n") : undefined
    // O contexto do SessionStart só sai do guardado quando um prompt é
    // entregue ou enfileirado: quem chama decide e chama
    // `consumeSessionHookContext` nesse momento. Aqui apenas se anexa.
    return combined
  }

  /**
   * Devolve texto e chips ao compositor sem duplicar (T62): os chips que já
   * estão no mapa (adicionados durante o hook, para a mensagem seguinte)
   * ficam onde estão; os que faltam voltam a entrar com os mesmos ids e
   * parts. `queuedEdit` não apaga texto entretanto escrito (anexa-o a seguir).
   */
  private restoreComposerAfterBlock(text: string, snapshot: readonly ChipWithPart[]): void {
    for (const item of snapshot) {
      if (!this.chips.has(item.chip.id)) this.chips.set(item.chip.id, { ...item })
    }
    this.post({
      type: "queuedEdit",
      text,
      chips: [...this.chips.values()].map((c) => ({ ...c.chip })),
    })
    this.postChips()
  }

  /** O contexto de `SessionStart` guardado sai quando o prompt é entregue/enfileirado. */
  private consumeSessionHookContext(sid: string): void {
    this.hookSessionContext.delete(sid)
    this.hookSessionStarted.add(sid)
  }

  /**
   * `PostToolUse` de uma tool ao vivo concluída (T62): uma vez por id de
   * chamada, sem bloquear o fluxo. Saída não-zero avisa com a última linha
   * do stderr. O histórico reposto não passa por aqui.
   */
  private notePostToolUse(part: Extract<UiPart, { type: "tool" }>): void {
    if (this.hookPostDone.has(part.id)) return
    this.hookPostDone.add(part.id)
    if (this.hookPostDone.size > 500) {
      const first = this.hookPostDone.values().next().value
      if (first !== undefined) this.hookPostDone.delete(first)
    }
    const sid = this.sessionID
    const cwd = this.runtime.hookRunner.workspaceRoot()
    if (!sid || !cwd) return
    const toolName = part.tool
    let toolInput: unknown
    try {
      toolInput = part.input ? JSON.parse(part.input) : undefined
    } catch {
      toolInput = part.input
    }
    void (async () => {
      try {
        const executions = await this.runtime.hookRunner.runToolEvent("PostToolUse", {
          hook_event_name: "PostToolUse",
          session_id: sid,
          cwd,
          tool_name: toolName,
          tool_input: toolInput,
          tool_response: part.output,
        })
        for (const { result } of executions) {
          if (result.exitCode !== 0) {
            const last = result.stderr.trim().split(/\r?\n/).filter((l) => l.trim() !== "").pop()
            this.postNotice(
              "warning",
              last
                ? `Hook PostToolUse para ${toolName} falhou: ${last}`
                : `Hook PostToolUse para ${toolName} falhou (código ${result.exitCode ?? "?"}).`,
            )
          }
        }
      } catch (err) {
        this.output.appendLine(`[chat] hook PostToolUse falhou: ${errorMessage(err)}`)
      }
    })()
  }

  /**
   * Hook `Stop` do fim de uma volta (T62): corre uma vez, no primeiro `idle`
   * real da volta armada em `deliverPrompt`. Não corre quando a volta foi
   * abortada/erro, nem na fila (`onEvent` drena-a antes). Com saída 2 e
   * contador por baixo do máximo, reenvia o stderr como prompt pelo caminho
   * normal — só se a mesma sessão continuar idle, a fila vazia e nada tiver
   * sido enviado/parado entretanto.
   */
  private async runStopHook(): Promise<void> {
    const armed = this.stopArmed
    this.stopArmed = undefined
    if (!armed || this.stopTurnAborted || this.stopRunning) return
    const bridge = this.bridge
    const sid = this.sessionID
    const cwd = this.runtime.hookRunner.workspaceRoot()
    if (!bridge || !sid || sid !== armed.sessionID || !cwd) return
    // `hookActivity` lê-se antes do primeiro `await` (antes do `canRun`):
    // tudo o que acontecer durante o `Stop`, incluindo durante o `canRun`,
    // invalida o resultado.
    const activityBefore = this.hookActivity
    if (!(await this.runtime.hookRunner.canRun())) return
    this.stopRunning = true
    try {
      const executions = await this.runtime.hookRunner.runEvent("Stop", {
        hook_event_name: "Stop",
        session_id: sid,
        cwd,
        stop_hook_active: this.stopCountInRow > 0,
      })
      // Puro (T62): um hook com timeout e código de saída não é "exit 2".
      const interpreted = interpretStopHook(
        executions.map((e) => ({
          exitCode: e.result.exitCode,
          stderr: e.result.stderr,
          timedOut: e.result.timedOut,
          failed: e.result.failed,
        })),
      )
      if (!interpreted.blocked) return
      if (!stopLoopAllows(this.stopCountInRow)) {
        this.postNotice(
          "warning",
          `O hook Stop pediu para continuar ${this.stopCountInRow} vezes seguidas; a parar aqui. Escreve uma mensagem para continuar.`,
        )
        this.output.appendLine("[chat] hook Stop: limite de reentradas atingido")
        return
      }
      // Só reentra se tudo se mantiver: mesma sessão/bridge, idle, fila vazia
      // e nenhum envio/submissão/paragem entretanto. O contador de actividade
      // tapa o que `stopArmed`/abortado não viam (uma volta curta já acabada,
      // um Stop premido enquanto o hook corria, um envio entretanto).
      if (this.hookActivity !== activityBefore) return
      if (this.bridge !== bridge || this.sessionID !== sid) return
      if (this.busy || this.messageQueue.size > 0) return
      if (this.stopArmed !== undefined || this.stopTurnAborted) return
      this.stopCountInRow = nextStopCount(this.stopCountInRow, true)
      this.output.appendLine("[chat] hook Stop pediu para continuar; a reenviar pelo caminho normal")
      await this.retryStopTurn(armed, interpreted.stderr)
    } catch (err) {
      this.output.appendLine(`[chat] hook Stop falhou: ${errorMessage(err)}`)
    } finally {
      this.stopRunning = false
    }
  }

  /**
   * Reenvio do `Stop` pelo caminho normal de prompt (T62): sem chips, sem
   * `UserPromptSubmit`, com o modelo e o agente efectivos da volta que acabou.
   */
  private async retryStopTurn(
    armed: { sessionID: string; modelID: string; agent: AgentName; variant?: string },
    stderr: string,
  ): Promise<void> {
    const bridge = this.bridge
    const sid = this.sessionID
    if (!bridge || !sid || sid !== armed.sessionID) return
    const text = stopHookPrompt(stderr)
    const entry: QueuedSend = {
      id: randomUUID(),
      sessionID: sid,
      text,
      modelID: armed.modelID,
      agent: armed.agent,
      ...(armed.variant ? { variant: armed.variant } : {}),
      chips: [],
      parts: [{ type: "text", text }],
    }
    try {
      await this.deliverPrompt(bridge, sid, entry, true)
    } catch (err) {
      this.output.appendLine(`[chat] reenvio do hook Stop falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: errorMessage(err) })
    }
  }

  /** Volta a mostrar as perguntas abertas desta conversa (vista recriada ou reconexão). */
  private postPendingQuestions(): void {
    for (const request of this.questions.values()) {
      if (this.ownsQuestion(request)) this.post({ type: "question", request })
    }
  }

  /**
   * Relê `GET /question` (pendentes do projeto) e junta as desta conversa:
   * cobre a pergunta feita enquanto a ligação estava em baixo ou antes de a
   * extensão arrancar — o caso em que o agente ficava parado sem cartão.
   */
  private async resyncQuestions(bridge: IOpencodeBridge): Promise<void> {
    if (!bridge.pendingQuestions) return
    try {
      const pending = await bridge.pendingQuestions()
      if (this.bridge !== bridge) return
      const open = new Set(pending.map((q) => q.id))
      for (const id of [...this.questions.keys()]) {
        if (!open.has(id)) {
          this.questions.delete(id)
          this.post({ type: "questionResolved", questionID: id })
        }
      }
      for (const request of pending) {
        if (this.questions.has(request.id)) continue
        if (this.ownsQuestion(request)) {
          this.offerQuestion(request)
        } else if (request.sessionID !== this.sessionID) {
          // Talvez de um subagente cuja ligação ao pai ainda não se conhece
          // (extensão reiniciada): o runtime sobe pelo `parentID` até ao dono.
          this.runtime.routeQuestion(request)
        }
      }
    } catch (err) {
      this.output.appendLine(`[chat] ler perguntas pendentes falhou: ${errorMessage(err)}`)
    }
  }

  /**
   * Ficheiro escolhido no menu `@` (`addFileChip`): vira chip com o mesmo
   * formato de `fileToPart`, depois de confirmar que está dentro do
   * workspace (como `openFile`) e existe. Um caminho já anexado como chip
   * de ficheiro não se duplica.
   */
  private async addFileChip(raw: string): Promise<void> {
    // T67: base/validação desta conversa (worktree ou workspace).
    const folders = this.validationFolders()
    const folder = this.baseFolder()
    if (folders.length === 0 || !folder) return
    const p = parseFileRef(raw).path
    if (p === "") return
    const target = path.isAbsolute(p) ? vscode.Uri.file(p) : vscode.Uri.joinPath(folder.uri, p)
    const inside = isInsideFolders(target.fsPath, folders, process.platform, realPathResolver)
    if (!inside) {
      this.post({ type: "error", message: "Caminho fora do projeto." })
      return
    }
    try {
      await vscode.workspace.fs.stat(target)
    } catch {
      this.post({ type: "error", message: `Ficheiro não encontrado: ${p}` })
      return
    }
    const item = fileToPart(target)
    const already = [...this.chips.values()].some(
      (c) => c.chip.kind === "file" && c.chip.label === item.chip.label,
    )
    if (already) {
      // Já anexado por outra via: a sugestão implícita igual também cai (T21).
      this.refreshImplicitContext()
      return
    }
    this.chips.set(item.chip.id, item)
    this.postChips()
    this.refreshImplicitContext()
  }

  /** Item escolhido no menu `@` (T58): despacha por categoria já resolvida. */
  private async addMentionChip(item: {
    kind: string
    label?: string
    value?: string
    symbol?: string
    line?: number
    symbolKind?: string
  }): Promise<void> {
    if (!item || typeof item !== "object") return
    switch (item.kind) {
      case "file":
        if (typeof item.value === "string" && item.value) await this.addFileChip(item.value)
        return
      case "folder":
        if (typeof item.value === "string" && item.value) await this.addFolderChip(item.value)
        return
      case "symbol":
        await this.addSymbolChip(item)
        return
      case "terminal":
        await this.addTerminalChip()
        return
      case "problems":
        await this.addProblemsChip(false)
        return
      case "problemsAll":
        await this.addProblemsChip(true)
        return
      case "browser": {
        // Item 7: a `browser` item with a value uses it (validated); without
        // a value it asks for the URL. The value is never trusted here.
        const value = typeof item.value === "string" ? item.value : ""
        if (value) {
          await this.addBrowserUrlChip(value)
        } else {
          await this.addBrowserChip()
        }
        return
      }
      default:
        this.post({ type: "error", message: "Menção desconhecida." })
        return
    }
  }

  /**
   * Item `@browser` escolhido (T68): pede o URL num InputBox da extensão
   * (http/https apenas, `safeExternalUrl`), lê o estado do MCP
   * `playwright` e só anexa o chip de texto quando ele está `connected`;
   * senão, nenhum chip e um aviso pt-PT com "Adicionar preset" (ou
   * "Ligar"). Cancelar não faz nada.
   */
  private async addBrowserChip(): Promise<void> {
    const url = await askBrowserUrl("Navegador (Playwright)")
    if (url === undefined) return
    await this.addBrowserUrlChip(url)
  }

  /**
   * URL fechado `@browser:<https URL>` (T68): valida de novo, limpa para
   * uma linha sem caracteres de controlo e anexa o chip só com o MCP
   * `playwright` ligado — o mesmo aviso pt-PT do `addBrowserChip`. The
   * chips belong to the composer and survive a session change (like
   * `addFileChip`), so only the disposed check remains after the awaits:
   * `ensureConnected()` may create the session, which must not lose the
   * first `@browser` of a conversation.
   */
  private async addBrowserUrlChip(raw: string): Promise<void> {
    const url = cleanBrowserUrl(typeof raw === "string" ? raw : "", safeExternalUrl)
    if (!url) {
      this.post({ type: "error", message: "URL inválido: usa um endereço https://… ou http://…" })
      return
    }
    let servers: Array<{ name: string; status: string }> = []
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      if (!bridge?.mcpStatus) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      servers = await bridge.mcpStatus()
    } catch (err) {
      this.reportError(err, "ler estado do servidor MCP falhou")
      return
    }
    const playwright = servers.find((s) => s.name === PLAYWRIGHT_MCP_SERVER)
    if (playwright?.status !== "connected") {
      await this.offerMcpNotConnected(servers)
      return
    }
    if (this.isDisposed) return
    const label = browserChipLabel(url)
    const already = [...this.chips.values()].some((c) => c.chip.kind === "browser" && c.chip.label === label)
    if (already) return
    const item = textToPart(label, browserAttachmentText(url), "browser")
    this.chips.set(item.chip.id, item)
    this.postChips()
  }

  /**
   * Aviso quando o MCP `playwright` não está ligado (T68): mostra a
   * mensagem pt-PT com "Adicionar preset" (sem servidor), "Ligar"
   * (servidor desligado) ou "Reiniciar servidor" (preset guardado mas o
   * servidor ainda não o conhece) e corre o fluxo correspondente. O
   * preset usa o fluxo único `addPlaywrightPreset` (o mesmo do painel
   * `/mcp`). Devolve `true` quando tratou a escolha; `false` em
   * cancelamento — nada foi anexado.
   */
  private async offerMcpNotConnected(servers: readonly { name: string; status: string }[]): Promise<boolean> {
    const savedNotRunning = await this.presetSavedNotRunning(servers)
    const choice = await playwrightNoticeAction(servers, savedNotRunning)
    if (choice === undefined) return false
    const playwright = servers.find((s) => s.name === PLAYWRIGHT_MCP_SERVER)
    if (choice === "Reiniciar servidor") {
      try {
        await this.runtime.restart()
        await this.postMcp()
      } catch (err) {
        this.reportError(err, "reiniciar o servidor falhou")
      }
      return true
    }
    if (choice === "Ligar" && playwright) {
      try {
        await this.mcpConnect(PLAYWRIGHT_MCP_SERVER)
      } catch (err) {
        this.reportError(err, "ligar servidor MCP falhou")
      }
      return true
    }
    if (choice === "Adicionar preset") {
      await this.addPlaywrightPreset()
      return true
    }
    return true
  }

  /** URL escolhida (`@url:<https URL>`, T58): valida e anexa como texto; nunca busca. */
  private addUrlChip(raw: string): void {
    const url = safeExternalUrl(typeof raw === "string" ? raw : "")
    if (!url) {
      this.post({ type: "error", message: "URL inválido: usa um endereço https://… ou http://…" })
      return
    }
    const already = [...this.chips.values()].some((c) => c.chip.kind === "url" && c.chip.label === url)
    if (already) return
    const item = textToPart(url, urlAttachmentText(url), "url")
    this.chips.set(item.chip.id, item)
    this.postChips()
  }

  /**
   * Pasta escolhida (T58): lista os ficheiros dentro, corta a 50 ficheiros
   * e 200 KB totais (com aviso em pt-PT), e anexa cada um como file part
   * mais o manifesto de texto. Reutiliza o glob de exclusão da query vazia.
   */
  private async addFolderChip(raw: string): Promise<void> {
    // T67: base/validação desta conversa (worktree ou workspace).
    const folders = this.validationFolders()
    const folder = this.baseFolder()
    if (folders.length === 0 || !folder) return
    const p = parseFileRef(raw).path.replace(/\/+$/, "")
    if (p === "") return
    const target = path.isAbsolute(p) ? vscode.Uri.file(p) : vscode.Uri.joinPath(folder.uri, p)
    const inside = isInsideFolders(target.fsPath, folders, process.platform, realPathResolver)
    if (!inside) {
      this.post({ type: "error", message: "Caminho fora do projeto." })
      return
    }
    let stat: vscode.FileStat
    try {
      stat = await vscode.workspace.fs.stat(target)
    } catch {
      this.post({ type: "error", message: `Pasta não encontrada: ${p}` })
      return
    }
    if ((stat.type & vscode.FileType.Directory) === 0) {
      await this.addFileChip(p)
      return
    }
    const dup = [...this.chips.values()].some((c) => c.chip.kind === "folder" && c.chip.label === p)
    if (dup) return
    const searchExclude = vscode.workspace.getConfiguration("search").get("exclude")
    const exclude = buildWorkspaceMentionExcludeGlob(searchExclude)
    const pattern = new vscode.RelativePattern(target, "**/*")
    let uris: vscode.Uri[] = []
    try {
      uris = await vscode.workspace.findFiles(pattern, exclude, 500)
    } catch (err) {
      this.output.appendLine(`[chat] listar pasta falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: "Não foi possível ler a pasta." })
      return
    }
    const rows: { rel: string; size: number; uri: vscode.Uri }[] = []
    for (const uri of uris) {
      if (uri.scheme !== "file") continue
      let size = 0
      try {
        size = (await vscode.workspace.fs.stat(uri)).size ?? 0
      } catch {
        continue
      }
      rows.push({ rel: relativePath(uri), size, uri })
    }
    rows.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0))
    const kept: { rel: string; size: number; uri: vscode.Uri }[] = []
    let bytes = 0
    for (const row of rows) {
      if (kept.length >= 50) break
      // Um ficheiro grande fica de fora; os mais pequenos a seguir ainda cabem.
      if (bytes + row.size > FOLDER_MAX_BYTES) continue
      kept.push(row)
      bytes += row.size
    }
    const totalBytes = rows.reduce((n, r) => n + r.size, 0)
    const warning = folderCapWarning(kept.length, rows.length, bytes, totalBytes)
    const files = kept.map((k) => k.rel)
    const text = folderAttachmentText(p, files, warning)
    const manifest = textToPart(p, text, "folder")
    // Um só chip para a pasta: remover o chip tira também os ficheiros.
    this.chips.set(manifest.chip.id, {
      ...manifest,
      extraParts: kept.map((row) => fileToPart(row.uri).part),
    })
    this.postChips()
    if (warning) this.post({ type: "error", message: warning })
  }

  /**
   * Símbolos do workspace para o menu `@` (T58), pelos serviços de
   * linguagem do VS Code: o `GET /find/symbol` do servidor 1.19.6 devolve
   * sempre uma lista vazia. Só símbolos dentro do projeto; uma procura
   * lenta ou falhada não atrasa os ficheiros do menu.
   */
  private async searchSymbols(query: string): Promise<UiMentionItem[]> {
    if (query.trim().length < 2) return []
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const found = await Promise.race([
        Promise.resolve(
          vscode.commands.executeCommand<vscode.SymbolInformation[]>(
            "vscode.executeWorkspaceSymbolProvider",
            query,
          ),
        ),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), 1500)
        }),
      ])
      const raw = (found ?? [])
        .filter(
          (s) =>
            s.location.uri.scheme === "file" &&
            vscode.workspace.getWorkspaceFolder(s.location.uri) !== undefined &&
            !/[\\/]node_modules[\\/]/.test(s.location.uri.fsPath),
        )
        .map((s) => ({
          name: s.name.replace(/\(\)$/, ""),
          // `SymbolKind` começa em 0 no VS Code e em 1 no LSP.
          kind: s.kind + 1,
          container: s.containerName,
          location: { uri: relativePath(s.location.uri), range: s.location.range },
        }))
      return toSymbolMentionItems(raw)
    } catch (err) {
      this.output.appendLine(`[chat] procurar símbolos falhou: ${errorMessage(err)}`)
      return []
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  /** Símbolo escolhido (T58): valida o caminho e anexa ficheiro + texto. */
  private async addSymbolChip(item: {
    value?: string
    symbol?: string
    line?: number
    symbolKind?: string
  }): Promise<void> {
    const name = typeof item.symbol === "string" ? item.symbol.trim() : ""
    const filePath = typeof item.value === "string" ? item.value.trim() : ""
    if (!name || !filePath) {
      this.post({ type: "error", message: "Símbolo inválido." })
      return
    }
    // T67: base/validação desta conversa (worktree ou workspace).
    const folders = this.validationFolders()
    const folder = this.baseFolder()
    if (folders.length === 0 || !folder) return
    // O caminho vem do webview: a guarda do projecto corre sempre.
    const target = path.isAbsolute(filePath)
      ? vscode.Uri.file(filePath)
      : vscode.Uri.joinPath(folder.uri, filePath)
    const inside = isInsideFolders(target.fsPath, folders, process.platform, realPathResolver)
    if (!inside) {
      this.post({ type: "error", message: "Caminho fora do projeto." })
      return
    }
    try {
      await vscode.workspace.fs.stat(target)
    } catch {
      this.post({ type: "error", message: `Ficheiro não encontrado: ${filePath}` })
      return
    }
    const line = typeof item.line === "number" && item.line > 0 ? Math.floor(item.line) : 1
    const built = symbolToParts({
      uri: target,
      name,
      line,
      kindLabel: item.symbolKind ?? symbolKindLabel(0),
      range: { start: { line: line - 1, character: 0 }, end: { line: line - 1, character: 0 } },
    })
    const already = [...this.chips.values()].some((c) => c.chip.label === built.chip.label)
    if (already) return
    const item2: ChipWithPart = {
      chip: built.chip,
      part: built.parts[0],
      ...(built.parts[1] ? { extraParts: [built.parts[1]] } : {}),
    }
    this.chips.set(item2.chip.id, item2)
    this.postChips()
  }

  /**
   * `@terminal` (T58): últimas 200 linhas da saída recente do terminal
   * activo (shell integration), ou a selecção do terminal quando existe.
   * Sem nenhum dos dois, aviso em pt-PT e nada anexa.
   */
  private async addTerminalChip(): Promise<void> {
    const active = vscode.window.activeTerminal ?? vscode.window.terminals[vscode.window.terminals.length - 1]
    if (active) {
      const lines = this.terminalOutputLines(active)
      if (lines.length) {
        const text = terminalAttachmentText(lines)
        const label = active.name && active.name !== "" ? `@terminal · ${active.name}` : "@terminal"
        const item = textToPart(label, text, "terminal")
        this.chips.set(item.chip.id, item)
        this.postChips()
        return
      }
    }
    // Sem saída capturada: a selecção do terminal (quando o utilizador a fez).
    const sel = (vscode.window as unknown as { activeTerminalSelection?: { value?: string } }).activeTerminalSelection
    const selected = sel && typeof sel.value === "string" ? sel.value.trim() : ""
    if (selected) {
      const item = textToPart("@terminal", `Selecção do terminal:\n${selected}`, "terminal")
      this.chips.set(item.chip.id, item)
      this.postChips()
      return
    }
    this.post({
      type: "error",
      message:
        "Sem saída recente do terminal para anexar. Corre um comando no terminal (com integração de shell activa) e tenta outra vez.",
    })
  }

  /** `@problemas` / `@problemas:todos` (T58): diagnósticos do ficheiro activo ou do workspace. */
  private async addProblemsChip(all: boolean): Promise<void> {
    const diags = this.collectDiagnostics(all)
    if (!diags.length) {
      this.post({
        type: "error",
        message: all
          ? "Não há problemas no workspace."
          : "Não há problemas no ficheiro activo.",
      })
      return
    }
    const { text } = problemsAttachmentText(diags)
    const label = all ? "@problemas:todos" : "@problemas"
    const item = textToPart(label, text, "problems")
    this.chips.set(item.chip.id, item)
    this.postChips()
  }

  private collectDiagnostics(all: boolean): ProblemDiag[] {
    const severityLabel = (sev: vscode.DiagnosticSeverity | undefined): string => {
      switch (sev) {
        case vscode.DiagnosticSeverity.Error:
          return "Erro"
        case vscode.DiagnosticSeverity.Warning:
          return "Aviso"
        case vscode.DiagnosticSeverity.Information:
          return "Informação"
        case vscode.DiagnosticSeverity.Hint:
          return "Dica"
        default:
          return "Aviso"
      }
    }
    const toProblem = (uri: vscode.Uri, d: vscode.Diagnostic): ProblemDiag | undefined => {
      const fileLabel = relativePath(uri)
      const norm = normalizeDiagnostics([
        {
          message: d.message,
          range: {
            startLine: d.range.start.line,
            startCharacter: d.range.start.character,
            endLine: d.range.end.line,
            endCharacter: d.range.end.character,
          },
          severity: severityLabel(d.severity),
          source: d.source,
          code: typeof d.code === "string" || typeof d.code === "number" ? d.code : undefined,
        } satisfies DiagnosticLike,
      ])[0]
      if (!norm) return undefined
      return {
        fileLabel,
        line: norm.range.startLine + 1,
        severity: norm.severity ?? "Aviso",
        message: norm.message,
        ...(norm.source ? { source: norm.source } : {}),
        ...(norm.code !== undefined ? { code: norm.code } : {}),
      }
    }
    const out: ProblemDiag[] = []
    if (all) {
      for (const [uri, list] of vscode.languages.getDiagnostics()) {
        if (uri.scheme !== "file") continue
        for (const d of list) {
          const p = toProblem(uri, d)
          if (p) out.push(p)
        }
      }
    } else {
      const editor = vscode.window.activeTextEditor
      if (!editor || editor.document.uri.scheme !== "file") return []
      const list = vscode.languages.getDiagnostics(editor.document.uri)
      for (const d of list) {
        const p = toProblem(editor.document.uri, d)
        if (p) out.push(p)
      }
    }
    out.sort((a, b) => (a.fileLabel === b.fileLabel ? a.line - b.line : a.fileLabel < b.fileLabel ? -1 : 1))
    return out
  }

  /** `"provider/modelo"` do input, com o provider configurado como reserva. */
  private parseModel(modelID: string): { providerID: string; modelID: string } {
    const fallbackProviderID =
      vscode.workspace.getConfiguration("opencodeChat").get<string>("providerID") ?? "opencode-go"
    return parseModelID(modelID, fallbackProviderID)
  }

  // ---------- Ligação ao servidor ----------

  /**
   * Repõe o histórico da sessão no webview. Os `step-finish` dele voltam a
   * alimentar o uso do cabeçalho (T15, com o modelo da última mensagem do
   * assistente): como o acumulador é por id de part, repor não duplica o
   * custo já visto ao vivo. Quem repõe depois de desfazer/refazer limpa o
   * acumulador antes (ver `serverSlash`), para não contar mensagens
   * revertidas; a troca de sessão já o limpa em `setSessionID`.
   */
  private async replayHistory(bridge: IOpencodeBridge, sid: string): Promise<void> {
    try {
      const history = await bridge.history(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      // Início da sessão (T35): a primeira mensagem do utilizador do
      // histórico, com o `time.created` dela quando a bridge o traz. Vale
      // também a seguir a um revert, onde o histórico já vem cortado.
      const derivedStart = firstUserMessageStartedAt(history)
      if (derivedStart !== undefined) this.sessionStartedAt = derivedStart
      // T62: uma sessão reposta com mensagens já não corre `SessionStart`
      // (o hook é só para sessões novas); a marca evita a leitura extra.
      if (history.some((h) => h.role === "user")) this.hookSessionStarted.add(sid)
      for (const h of history) {
        if (h.role === "user") {
          this.post({
            type: "userMessage",
            id: h.id,
            text: h.text,
            chips: (h.images ?? []).map((image) => ({
              id: randomUUID(),
              label: image.filename,
              kind: "image" as const,
              thumb: image.url,
            })),
            ...(h.createdAt !== undefined ? { createdAt: h.createdAt } : {}),
          })
        } else {
          if (h.modelID) this.usageModelID = h.modelID
          for (const part of h.parts) {
            this.usage.addPart(part)
            // Diff inline (T37): completa o diff pela reserva do working
            // set quando o metadata não o traz. Nos `step-finish`, carimba
            // a variante que essa mensagem do assistente usou (T41).
            const enriched = this.enrichStepFinish(this.enrichToolPart(part), h.variant)
            this.rememberDiffBackfill(enriched)
            // Histórico reposto (T38, revisão): idem ao vivo — o metadata
            // volta a alimentar as decorações do editor sem working set.
            this.rememberMetadataDiff(part, enriched)
            this.post({
              type: "partUpdate",
              part: enriched,
              ...(h.createdAt !== undefined ? { createdAt: h.createdAt } : {}),
            })
          }
        }
      }
      // Depois das bolhas: a pílula de tempo repõe-se com o início derivado
      // (ou desconhecido, se o histórico não trouxer datas) — um
      // `sessionReset` anterior já limpou o valor da vista (T35).
      this.postSessionTime()
      this.postUsage()
      // T63: o histórico reposto pode trazer tarefas ainda a correr.
      this.refreshRunningTasks()
    } catch (err) {
      this.output.appendLine(`[chat] histórico falhou: ${errorMessage(err)}`)
    }
  }

  /**
   * Regista o início da sessão na primeira mensagem do utilizador (T35).
   * `at` é o `time.created` do servidor quando a bridge o traz (evento
   * `userMessage`); sem ele vale o momento presente do envio. Só a primeira
   * vez por sessão: envios seguintes não mexem no valor.
   */
  private noteFirstUserMessage(at?: number): void {
    if (!this.sessionID || this.sessionStartedAt !== undefined) return
    this.sessionStartedAt = validStartedAt(at) ?? Date.now()
    this.postSessionTime()
  }

  /** Envia ao webview o início da sessão activa (T35); sem início conhecido, vai ausente e a pílula esconde-se. */
  private postSessionTime(): void {
    this.post(
      this.sessionStartedAt !== undefined
        ? { type: "sessionTime", startedAt: this.sessionStartedAt }
        : { type: "sessionTime" },
    )
  }

  /** Ressincroniza estado e permissões pendentes (após reconexão ou vista nova). */
  private async resync(): Promise<void> {
    const bridge = this.bridge
    const sid = this.sessionID
    if (!bridge || !sid) return
    try {
      const state = await bridge.getStatus(sid)
      const perms = await bridge.pendingPermissions(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      this.busy = state === "busy"
      // T63: ressync/replay nunca notifica — o estado lido arma só a volta
      // que ele próprio confirma a correr (e o primeiro idle dela notifica).
      this.turnNotificationArmed = state === "busy"
      this.turnAbortedByUser = false
      this.setServerActivity(state === "busy" ? "busy" : "ready")
      this.post({ type: "status", state })
      // O SDK v1 devolve [] aqui; as pendentes vêm do mapa guardado nos eventos.
      for (const request of perms) this.pending.add(request)
      this.postPendingPermissions()
    } catch (err) {
      this.output.appendLine(`[chat] ressincronização falhou: ${errorMessage(err)}`)
    }
    await this.resyncQuestions(bridge)
    await this.resyncTodos(bridge, sid)
    await this.resyncChanges(bridge, sid)
    await this.resyncRedo(bridge, sid)
    // T63: fotografia das tarefas em execução ao ressincronizar (replay/reconexão).
    this.refreshRunningTasks()
    // Pílula MCP (T53): nova fotografia ao ressincronizar, como os todos.
    void this.postMcp()
    // O agente pode ter terminado enquanto estávamos desligados: idle repõe
    // a fila ao caminho (a próxima mensagem em fila é enviada, T18).
    await this.drainQueue()
  }

  /**
   * Relê o ponto de retorno da sessão (`Session.revert` no servidor) e repõe
   * a barra do "Refazer" (T17): cobre a vista recriada e o rearranque, onde
   * o `redoAvailable` do revert ao vivo já não existe. Falha só fica no canal
   * de saída e mantém o estado que o webview já tem.
   */
  private async resyncRedo(bridge: IOpencodeBridge, sid: string): Promise<void> {
    try {
      const revertID = await bridge.getRevertMessageID(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      this.post({ type: "redoAvailable", available: revertID !== undefined })
    } catch (err) {
      this.output.appendLine(`[chat] ler ponto de retorno falhou: ${errorMessage(err)}`)
    }
  }

  /**
   * Relê as tarefas via `session.todo` e repõe a lista no webview (o
   * `todo.updated` perdido numa reconexão não volta). Falha só fica no
   * canal de saída e mantém a última lista conhecida.
   */
  private async resyncTodos(bridge: IOpencodeBridge, sid: string): Promise<void> {
    try {
      const todos = await bridge.getTodos(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      this.todos = todos
      this.postTodos()
    } catch (err) {
      this.output.appendLine(`[chat] ler tarefas falhou: ${errorMessage(err)}`)
    }
  }

  /** Volta a enviar ao webview a última lista de tarefas da sessão activa. */
  private postTodos(): void {
    this.post({ type: "todos", todos: this.todos })
  }

  // ----- T50: copiar / exportar / marcadores -----

  /** Envia ao webview os marcadores da sessão activa (T50). */
  private postBookmarks(): void {
    const sid = this.sessionID
    if (!sid) return
    const list: UiBookmark[] = bookmarksForSession(this.bookmarks, sid).map((b) => ({ ...b }))
    this.post({ type: "bookmarks", bookmarks: list })
  }

  /** Persiste a lista partilhada de marcadores no `workspaceState` (T50). */
  private saveBookmarks(): void {
    void this.context.workspaceState.update(BOOKMARKS_KEY, this.bookmarks)
  }

  private async copyToClipboard(text: string): Promise<void> {
    await vscode.env.clipboard.writeText(text)
  }

  /** Botão "Copiar" de um turno do assistente e `/copy` (T50). */
  private async copyTurn(messageID?: string): Promise<void> {
    try {
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem sessão activa para copiar." })
        return
      }
      const history = await bridge.history(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      const wanted = typeof messageID === "string" ? messageID.trim() : ""
      const targetID = wanted || lastAssistantMessageID(history)
      if (!targetID || (wanted !== "" && !hasAssistantMessage(history, wanted))) {
        this.post({
          type: "error",
          message: wanted
            ? "Esta resposta não está no histórico desta sessão."
            : "Não há nenhuma resposta para copiar.",
        })
        return
      }
      const turn = history.find((h) => h.role === "assistant" && h.parts[0]?.messageID === targetID)
      const markdown = turn && turn.role === "assistant" ? turnToMarkdown(turn.parts) : ""
      if (!markdown.trim()) {
        this.post({ type: "error", message: "Esta resposta está vazia." })
        return
      }
      await this.copyToClipboard(markdown)
      void vscode.window.showInformationMessage("Resposta copiada.")
    } catch (err) {
      this.reportError(err, "copiar resposta falhou")
    }
  }

  /** Botão "Copiar" de uma mensagem do utilizador (T50). */
  private async copyUserMessage(messageID: string): Promise<void> {
    try {
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid || typeof messageID !== "string" || !messageID.trim()) {
        this.post({ type: "error", message: "Sem sessão activa para copiar." })
        return
      }
      const history = await bridge.history(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      if (!hasUserMessage(history, messageID)) {
        this.post({ type: "error", message: "Esta mensagem não está no histórico desta sessão." })
        return
      }
      const entry = history.find((h) => h.role === "user" && h.id === messageID)
      const text = entry && entry.role === "user" ? userTurnToMarkdown(entry.text) : ""
      if (!text.trim()) {
        this.post({ type: "error", message: "Esta mensagem está vazia." })
        return
      }
      await this.copyToClipboard(text)
      void vscode.window.showInformationMessage("Mensagem copiada.")
    } catch (err) {
      this.reportError(err, "copiar mensagem falhou")
    }
  }

  /** Botão "Marcar"/"Desmarcar" (T50): alterna o marcador e confirma com `bookmarks`. */
  private async toggleBookmark(messageID?: string): Promise<void> {
    try {
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem sessão activa para marcar." })
        return
      }
      const history = await bridge.history(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      const wanted = typeof messageID === "string" ? messageID.trim() : ""
      const turn = assistantTurnOf(history, wanted === "" ? undefined : wanted)
      if (!turn) {
        this.post({
          type: "error",
          message: wanted
            ? "Esta resposta não está no histórico desta sessão."
            : "Não há nenhuma resposta para marcar.",
        })
        return
      }
      const candidate = makeBookmark(sid, turn.messageID, turn.text)
      if (!candidate) return
      const result = toggleBookmarkInList(this.bookmarks, candidate)
      this.bookmarks = result.bookmarks
      this.saveBookmarks()
      this.postBookmarks()
      void vscode.window.showInformationMessage(result.bookmarked ? "Resposta marcada." : "Marcador removido.")
    } catch (err) {
      this.reportError(err, "marcar resposta falhou")
    }
  }

  /** `/export` (T50): QuickPick, depois ficheiro (`showSaveDialog` + `workspace.fs`) ou clipboard. */
  private async exportSlash(): Promise<void> {
    try {
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem sessão activa para exportar." })
        return
      }
      const pick = await vscode.window.showQuickPick(
        [
          { label: "Markdown (ficheiro)", format: "markdown" as const },
          { label: "JSON (ficheiro)", format: "json" as const },
          { label: "Copiar Markdown", format: "copy" as const },
        ],
        { title: "Exportar conversa", placeHolder: "Escolhe o formato" },
      )
      if (!pick) return
      if (this.bridge !== bridge || this.sessionID !== sid) return
      const history = await bridge.history(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      const title = this.sessionTitle?.trim() ? this.sessionTitle : "sessao"
      if (pick.format === "copy") {
        const markdown = conversationToMarkdown(history, title)
        if (!markdown.trim()) {
          this.post({ type: "error", message: "A conversa está vazia." })
          return
        }
        await this.copyToClipboard(markdown)
        void vscode.window.showInformationMessage("Conversa copiada em Markdown.")
        return
      }
      const isJson = pick.format === "json"
      const content = isJson
        ? conversationToJson(bridge.rawMessages ? await bridge.rawMessages(sid) : [])
        : conversationToMarkdown(history, title)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      if (!content.trim()) {
        this.post({ type: "error", message: "A conversa está vazia." })
        return
      }
      const folder = vscode.workspace.workspaceFolders?.[0]
      const defaultUri = folder
        ? vscode.Uri.joinPath(folder.uri, exportFileName(title, isJson ? "json" : "md"))
        : undefined
      const uri = await vscode.window.showSaveDialog({
        defaultUri,
        filters: isJson ? { JSON: ["json"] } : { Markdown: ["md"] },
      })
      if (!uri) return
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(content))
      void vscode.window.showInformationMessage(`Conversa exportada para ${uri.fsPath}.`)
    } catch (err) {
      this.reportError(err, "exportar conversa falhou")
    }
  }

  /** `/bookmarks` (T50): lista os marcadores desta sessão e rola até ao escolhido. */
  private async showBookmarks(): Promise<void> {
    try {
      const sid = this.sessionID
      if (!sid) {
        this.post({ type: "error", message: "Sem sessão activa." })
        return
      }
      const list = bookmarksForSession(this.bookmarks, sid)
      if (list.length === 0) {
        void vscode.window.showInformationMessage("Não há respostas marcadas nesta sessão.")
        return
      }
      const pick = await vscode.window.showQuickPick(
        list.map((b) => ({
          label: b.excerpt || "(sem texto)",
          description: new Date(b.createdAt).toLocaleString("pt-PT"),
          messageID: b.messageID,
        })),
        { title: "Respostas marcadas", placeHolder: "Escolhe uma resposta marcada" },
      )
      if (!pick) return
      await this.focusConversation()
      this.post({ type: "scrollToMessage", messageID: pick.messageID })
    } catch (err) {
      this.reportError(err, "listar marcadores falhou")
    }
  }

  // ----- T56: revisão do plano -----

  /** Envia ao webview a barra de revisão actual (ou `null` para a esconder). */
  private postPlanReview(): void {
    const state = this.planReviewState
    const review: UiPlanReview | null = state
      ? { messageID: state.messageID, opened: state.opened }
      : null
    this.post({ type: "planReview", review })
  }

  /**
   * Último turno do assistente com texto de plano do histórico da sessão
   * activa (T56), validado contra a sessão desta conversa. Sem sessão ou
   * sem ligação, `undefined`.
   */
  private async lastPlanTurnOfHistory(
    messageID?: string,
  ): Promise<{ messageID: string; text: string } | undefined> {
    const bridge = this.bridge
    const sid = this.sessionID
    if (!bridge || !sid) return undefined
    const history = await bridge.history(sid)
    if (this.bridge !== bridge || this.sessionID !== sid) return undefined
    return lastPlanTurn(history, messageID)
  }

  /**
   * "Abrir plano" (T56): abre o plano como documento Markdown editável
   * (untitled `plan-<curto>.md`, beside do chat) e repõe a barra com
   * `opened: true` (o webview passa a mostrar também "Enviar feedback").
   * Reabrir com o documento já aberto só o foca — nunca o reescreve por
   * cima das edições do utilizador. Sem plano conhecido desta sessão,
   * erro em pt-PT.
   */
  private async openPlanReview(messageID: string): Promise<void> {
    try {
      const expected = this.planReviewState?.messageID
      const wanted =
        typeof messageID === "string" && messageID.trim() !== "" ? messageID.trim() : undefined
      // A barra só existe para o turno que a extensão guardou; sem barra
      // (vista recriada), o do clique é o único id conhecido — e continua
      // a ser validado contra o histórico abaixo.
      const target = wanted ?? expected
      if (!target) {
        this.post({ type: "error", message: "Não há nenhum plano para rever." })
        return
      }
      const turn = await this.lastPlanTurnOfHistory(target)
      if (!turn) {
        this.post({
          type: "error",
          message: "Este plano não está no histórico desta sessão.",
        })
        return
      }
      this.planReviewState = { messageID: turn.messageID, originalText: turn.text, opened: true }
      this.postPlanReview()
      await this.showPlanDocument(turn.text, turn.messageID)
    } catch (err) {
      this.reportError(err, "abrir plano falhou")
    }
  }

  /** Documento untitled do plano, beside do chat; já aberto, só foca. */
  private async showPlanDocument(planText: string, messageID: string): Promise<void> {
    const uri = this.planDocumentUri(messageID)
    const doc = this.openPlanDocument(messageID) ?? (await vscode.workspace.openTextDocument(uri))
    if (doc.getText() === "") {
      const edit = new vscode.WorkspaceEdit()
      edit.insert(uri, new vscode.Position(0, 0), planDocumentText(planText))
      await vscode.workspace.applyEdit(edit)
    }
    if (doc.languageId !== "markdown") await vscode.languages.setTextDocumentLanguage(doc, "markdown")
    // Já visível, foca-o onde está em vez de abrir outra coluna.
    const shown = vscode.window.visibleTextEditors.find((e) => e.document === doc)
    await vscode.window.showTextDocument(doc, {
      preview: false,
      viewColumn: shown?.viewColumn ?? vscode.ViewColumn.Beside,
    })
    await this.focusConversation()
  }

  /** Documento untitled de um turno de plano: um por turno, com nome estável. */
  private planDocumentUri(messageID: string): vscode.Uri {
    return vscode.Uri.from({ scheme: "untitled", path: planDocumentName(this.sessionID, messageID) })
  }

  private openPlanDocument(messageID: string): vscode.TextDocument | undefined {
    const wanted = this.planDocumentUri(messageID).toString()
    return vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === wanted)
  }

  /** Texto do plano a usar: o documento editado, se estiver aberto, ou o original. */
  private planTextForAction(turn: { messageID: string; text: string }): string {
    return this.openPlanDocument(turn.messageID)?.getText() ?? turn.text
  }

  /**
   * "Implementar" (T56): sai do Plan (modo e agente voltam atrás) e envia
   * o prompt de implementação com o texto actual do documento. O agente
   * do envio é o efectivo depois da saída do Plan — nunca `plan` aqui, e
   * nunca colapsado para `build` quando a conversa tinha outro primário
   * guardado (`effectiveAgentForSend` resolve por esta ordem). Sem texto
   * no documento, erro em pt-PT e nada sai nem muda.
   */
  private async implementPlan(
    messageID: string,
    modelID: string,
    agent: AgentName,
  ): Promise<void> {
    try {
      const turn = await this.planTurnForAction(messageID)
      if (!turn) return
      const prompt = buildImplementPrompt(this.planTextForAction(turn))
      if (!prompt) {
        this.post({
          type: "error",
          message: "O documento do plano está vazio: escreve o plano ou volta a abrir o documento.",
        })
        return
      }
      if (this.permissionMode === "plan") this.setPermissionMode(this.modeBeforePlan)
      this.planReviewState = undefined
      this.postPlanReview()
      await this.sendPromptText(prompt, modelID, this.effectiveAgentForSend(agent))
    } catch (err) {
      this.reportError(err, "implementar o plano falhou")
    }
  }

  /**
   * "Enviar feedback" (T56): fica no Plan e envia o diff entre o plano
   * original e o documento editado, mais os comentários do utilizador.
   * Sem diff nem comentários, erro em pt-PT e nada é enviado.
   */
  private async sendPlanFeedback(
    messageID: string,
    modelID: string,
    agent: AgentName,
  ): Promise<void> {
    try {
      const turn = await this.planTurnForAction(messageID)
      if (!turn) return
      const prompt = buildFeedbackPrompt(turn.text, this.planTextForAction(turn))
      if (!prompt) {
        this.post({
          type: "error",
          message: "Sem alterações nem comentários no documento: edita o plano ou acrescenta um comentário.",
        })
        return
      }
      // Fica no Plan: o agente efectivo continua o `plan` (modo manda).
      await this.sendPromptText(prompt, modelID, this.effectiveAgentForSend(agent))
      // O plano antigo foi revisto: a barra cai; o próximo turno Plan
      // volta a mostrá-la com o texto revisto.
      this.planReviewState = undefined
      this.postPlanReview()
    } catch (err) {
      this.reportError(err, "enviar feedback do plano falhou")
    }
  }

  /**
   * "Rejeitar" (T56): fica no Plan e fecha a barra. Só o turno guardado
   * (ou o indicado e conhecido do histórico) pode ser rejeitado.
   */
  private async rejectPlan(messageID: string): Promise<void> {
    try {
      const turn = await this.planTurnForAction(messageID)
      if (!turn) return
      this.rejectedPlanID = turn.messageID
      this.planReviewState = undefined
      this.postPlanReview()
    } catch (err) {
      this.reportError(err, "rejeitar o plano falhou")
    }
  }

  /** Turno do plano validado para uma acção da barra (T56); erro pt-PT quando não existe. */
  private async planTurnForAction(
    messageID: string,
  ): Promise<{ messageID: string; text: string } | undefined> {
    const wanted = typeof messageID === "string" ? messageID.trim() : ""
    if (!wanted) {
      this.post({ type: "error", message: "Não há nenhum plano para rever." })
      return undefined
    }
    const inHistory = await this.lastPlanTurnOfHistory(wanted)
    if (!inHistory) {
      this.post({
        type: "error",
        message: "Este plano não está no histórico desta sessão.",
      })
      return undefined
    }
    // O original guardado na barra é a referência do diff; sem barra
    // (vista recriada), vale o texto do histórico tal qual.
    if (this.planReviewState?.messageID === inHistory.messageID) {
      return { messageID: inHistory.messageID, text: this.planReviewState.originalText }
    }
    return inHistory
  }

  /**
   * Envia um prompt de texto montado pela extensão (T56) pelo caminho
   * normal do `send` — fila (T18) incluída — sem tocar nos chips do
   * input: o texto já traz tudo o que precisa. Modelo/variante são os do
   * compositor, como no envio normal.
   *
   * Devolve `true` quando a mensagem foi entregue (`deliverPrompt` —
   * uma falha aí lança) ou ficou em fila; `false` quando a fila a
   * recusou (nada foi enviado nem enfileirado). Quem envia comentários
   * de diff só os limpa com `true` (T69): a fila recusar em silêncio não
   * pode apagar comentários do utilizador.
   */
  private async sendPromptText(text: string, modelID: string, agent: AgentName): Promise<boolean> {
    await this.ensureConnected()
    const bridge = this.bridge
    const sid = this.sessionID
    if (!bridge || !sid) throw new Error("Sem ligação ao servidor OpenCode.")
    const variant = this.variantForModel(modelID)
    const entry: QueuedSend = {
      id: randomUUID(),
      sessionID: sid,
      text,
      modelID,
      agent,
      ...(variant ? { variant } : {}),
      // Prompt montado pela extensão a partir do plano (C1): o texto
      // traz conteúdo do servidor, nunca é intenção digitada tal qual.
      synthetic: true,
      chips: [],
      parts: [{ type: "text", text }],
    }
    if (this.messageQueue.paused) this.messageQueue.resume()
    if (shouldQueueMessage(this.busy, this.messageQueue.size)) {
      if (!this.messageQueue.enqueue(entry)) return false
      this.postQueue()
      void this.drainQueue()
      return true
    }
    await this.deliverPrompt(bridge, sid, entry)
    this.post({ type: "redoAvailable", available: false })
    return true
  }

  /**
   * `/review-plan` (T56): paridade Copilot — abre o documento do plano
   * actual. Fora do Plan, erro em pt-PT (a barra só faz sentido no Plan).
   * Sem turno de plano conhecido, erro em pt-PT.
   */
  private async reviewPlanSlash(): Promise<void> {
    if (this.permissionMode !== "plan") {
      this.post({
        type: "error",
        message: "A revisão do plano só está disponível no modo Plan.",
      })
      return
    }
    try {
      const turn =
        this.planReviewState ??
        (await this.lastPlanTurnOfHistory()) ??
        undefined
      const target = turn?.messageID
      if (!target) {
        this.post({
          type: "error",
          message: "Não há nenhum plano para rever nesta sessão.",
        })
        return
      }
      await this.openPlanReview(target)
    } catch (err) {
      this.reportError(err, "rever o plano falhou")
    }
  }

  /**
   * Fim de um turno Plan (T56): lê o histórico e, havendo texto de plano,
   * guarda-o como referência e mostra a barra. Chamado no `idle`; uma
   * leitura falhada fica só no canal de saída (a barra da vista anterior
   * não é apagada por um erro de leitura).
   */
  private async notePlanTurnFinished(): Promise<void> {
    if (this.permissionMode !== "plan" && this.liveTurnAgent !== "plan") return
    try {
      const turn = await this.lastPlanTurnOfHistory()
      if (!turn || turn.messageID === this.rejectedPlanID || this.busy) return
      this.planReviewState = {
        messageID: turn.messageID,
        originalText: turn.text,
        opened: false,
      }
      this.postPlanReview()
    } catch (err) {
      this.output.appendLine(`[chat] rever plano falhou: ${errorMessage(err)}`)
    }
  }

  /**
   * Relê o histórico reposto à procura de um plano já pronto (T56, vista
   * recriada/reinício): se o último turno com texto é um plano e o modo
   * actual é Plan, repõe a barra sem voltar a abrir o documento.
   */
  private async resyncPlanReview(): Promise<void> {
    if (this.permissionMode !== "plan") return
    if (this.planReviewState) {
      this.postPlanReview()
      return
    }
    try {
      const turn = await this.lastPlanTurnOfHistory()
      if (!turn || turn.messageID === this.rejectedPlanID || this.busy) return
      this.planReviewState = {
        messageID: turn.messageID,
        originalText: turn.text,
        opened: false,
      }
      this.postPlanReview()
    } catch (err) {
      this.output.appendLine(`[chat] rever plano falhou: ${errorMessage(err)}`)
    }
  }

  /**
   * Relê as alterações via `session.diff` (endpoint) e repõe a secção
   * "Alterações" (T20): cobre a vista recriada, a reconexão e o rearranque,
   * onde o evento `session.diff` ao vivo já passou. Os ficheiros mantidos
   * continuam fora da lista (`WorkingSet.replace`). Falha só fica no canal
   * de saída e mantém a última lista conhecida.
   */
  private async resyncChanges(bridge: IOpencodeBridge, sid: string): Promise<void> {
    try {
      const files = await bridge.getDiff(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      this.changes.replace(sid, files)
      this.backfillPartDiffs()
      for (const f of files) this.fireBeforeChange(f.file)
      // Reconstrói os "antes" contra o disco e publica a lista já com os
      // "Desfazer" desactivados onde o patch já não bate (T20).
      await this.refreshResolvedBefores(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      // Uma ressincronização a seguir ao `idle` do inline (T22) pode ser a
      // fotografia que faltava para abrir o diff do ficheiro.
      this.resolveInlineDiff(sid, files)
    } catch (err) {
      this.output.appendLine(`[chat] ler alterações falhou: ${errorMessage(err)}`)
    }
  }

  /** Volta a enviar ao webview a lista visível de alterações da sessão activa (T20). */
  private postFileChanges(): void {
    this.post({ type: "fileChanges", files: this.uiChanges() })
    // T69: the pending-comments button follows the same refresh (a kept/
    // undone file drops its comments in the manager hook below).
    this.postDiffCommentCount()
    // Alterações no editor (T38): a lista visível manda nas decorações —
    // ficheiro mantido/desfeito sai do editor, ficheiro novo entra.
    void this.editorChanges.refreshAll()
  }

  /**
   * Diff inline de uma part de tool de edição (T37), pronto para o webview:
   * com diff do metadata, o `file` é canonizado para a entrada do working
   * set quando ela casa (absoluto do servidor → relativo do `session.diff`)
   * ou relativizado contra as pastas do workspace; sem diff, cai para a
   * alteração do working set desse ficheiro (`fileDiffFromFileChange`),
   * quando ela já é conhecida.
   */
  private enrichToolPart(part: UiPart): UiPart {
    if (part.type !== "tool") return part
    if (part.diff) {
      const matched = this.changes.find(part.diff.file)
      // T67: relativiza contra as pastas desta conversa (worktree incluída).
      const folders = this.validationFolders()
      const file = matched
        ? matched.file
        : relativeDisplayPath(part.diff.file, folders, process.platform === "win32")
      return file === part.diff.file ? part : { ...part, diff: { ...part.diff, file } }
    }
    if (!isEditTool(part.tool)) return part
    const hint = toolFileHint(part)
    const change = hint ? this.changes.find(hint) : undefined
    if (!change) return part
    const diff = fileDiffFromFileChange(change)
    return diff ? { ...part, diff } : part
  }

  /**
   * Carimba a variante do prompt nos `step-finish` (T41): ao vivo é a da
   * volta em curso (`liveTurnVariant`), no histórico reposto a que a bridge
   * leu da mensagem do assistente (`h.variant`). Sem ela, a part vai como
   * veio — a linha de total do turno simplesmente não a mostra.
   */
  private enrichStepFinish(part: UiPart, variant: string | undefined): UiPart {
    if (part.type !== "step-finish" || part.variant || !variant) return part
    return { ...part, variant }
  }

  /** Guarda (ou limpa) a espera de reserva do diff inline desta part (T37). */
  private rememberDiffBackfill(part: UiPart): void {
    if (part.type !== "tool") return
    if (!part.diff && isEditTool(part.tool)) this.diffBackfill.set(part.id, part)
    else if (part.diff) this.diffBackfill.delete(part.id)
  }

  /**
   * Reenvia, já com diff, as parts de edição que foram mostradas sem ele
   * e cujo ficheiro entrou no working set entretanto (T37): corre depois
   * de cada fotografia nova do `session.diff`.
   */
  private backfillPartDiffs(): void {
    for (const [id, part] of [...this.diffBackfill]) {
      const enriched = this.enrichToolPart(part)
      if (enriched.type === "tool" && enriched.diff) {
        this.diffBackfill.delete(id)
        this.post({ type: "partUpdate", part: enriched })
      }
    }
  }

  /**
   * Guarda o diff do metadata desta part para o editor (T38, revisão):
   * só quando a part ORIGINAL já trazia `diff` do metadata — um diff
   * acabado de completar pela reserva do working set não entra, para um
   * "Desfazer" do working set não ressuscitar decorações por esta via. O
   * ficheiro guardado é o já canonizado pelo `enrichToolPart` (relativo
   * quando casa com o workspace). Repintar o editor aqui é o que faz as
   * faixas aparecerem logo sem esperar pelo `session.diff` (que, sem
   * git, nunca chega).
   */
  private rememberMetadataDiff(source: UiPart, enriched: UiPart): void {
    if (source.type !== "tool" || !source.diff) return
    if (enriched.type !== "tool" || !enriched.diff) return
    const change = fileChangeFromUiFileDiff(enriched.diff)
    if (!change) return
    const prev = this.metadataDiffs.get(source.id)
    if (
      prev &&
      prev.file === change.file &&
      prev.patches.join("\n") === change.patches.join("\n") &&
      prev.additions === change.additions &&
      prev.deletions === change.deletions
    ) {
      return
    }
    this.metadataDiffs.set(source.id, change)
    void this.editorChanges.refreshAll()
    // Primeira edição DESTA volta inline (T60): é aqui que o "a trabalhar…"
    // sai e o bloco alterado mais perto do cursor original é revelado.
    this.noteInlineEditLanded(change)
  }

  /**
   * Mostra o "a trabalhar…" de um pedido inline no editor com o documento
   * da âncora (T60). Sem editor visível com esse documento, nada é reaberto.
   */
  private showInlineWorking(id: number, anchor: InlineAnchor): void {
    this.inlineWorkingShown.add(id)
    this.editorChanges.showInlineWorking(id, anchor.fsPath, anchor.line)
  }

  /** Retira o "a trabalhar…" de um pedido (primeira edição, fim, falha). */
  private hideInlineWorking(id: number): void {
    this.inlineWorkingShown.delete(id)
    this.editorChanges.hideInlineWorking(id)
  }

  /** Retira todos os "a trabalhar…" desta conversa (sessão trocada, desligar). */
  private hideAllInlineWorking(): void {
    // Só os desta conversa: o gestor do editor é partilhado por todas.
    for (const id of this.inlineWorkingShown) this.editorChanges.hideInlineWorking(id)
    this.inlineWorkingShown.clear()
  }

  /**
   * Uma edição do metadata bateu no documento (T60): regista o ficheiro no
   * pedido em curso (é o que suprime o "não alterou" mesmo sem fotografia)
   * e, na primeira edição DO ALVO dessa volta, tira o "a trabalhar…" e
   * revela o bloco mais perto do cursor original — uma só vez por pedido,
   * sem roubar foco, sem mover um cursor que o utilizador mexeu (seguido
   * por eventos de selecção, não por posições), e sem reabrir um ficheiro
   * que já não está visível.
   */
  private noteInlineEditLanded(change: FileChange): void {
    if (this.inlineRequests.size === 0 || !change) return
    const sid = this.sessionID
    if (!sid) return
    const landed = this.inlineRequests.noteMetadataEdit(sid, change.file)
    if (!landed) return
    this.hideInlineWorking(landed.id)
    void this.revealInlineChange(landed, change)
  }

  /**
   * Revela (sem focar) o bloco alterado mais perto da âncora num editor
   * visível com o documento (T60). A decisão é a pura
   * (`cursorMoved`; `nearestChangedLine` escolhe o bloco) e
   * pode ser chamada da primeira edição (metadata) ou da fotografia do
   * fim da volta (reveal tardio, sem metadata): em qualquer caso, uma só
   * vez por pedido (`revealAttempted`). Se o editor ainda não recarregou
   * o documento do disco, espera (limitada) pelas faixas — ver
   * `EditorChangesManager.waitForChangedLines`.
   */
  private async revealInlineChange(req: PendingInlineRequest, change: FileChange): Promise<void> {
    if (!req || req.revealAttempted) return
    req.revealAttempted = true
    const anchor = req.anchor
    const editor = this.editorChanges.visibleEditorFor(anchor.fsPath)
    if (!editor) return
    if (req.cursorMoved) return
    const lines = await this.editorChanges.waitForChangedLines(anchor.fsPath, change)
    const fresh = this.editorChanges.visibleEditorFor(anchor.fsPath)
    if (!fresh) return
    if (req.cursorMoved) return
    const best = nearestChangedLine(lines, anchor.line)
    if (best === undefined) return
    const target = Math.min(Math.max(best, 0), Math.max(fresh.document.lineCount - 1, 0))
    const range = new vscode.Range(target, 0, target, 0)
    // Sem roubar o foco: só a vista rola até ao bloco e o cursor virtualiza
    // sem activar o editor; um utilizador noutro editor não é interrompido.
    fresh.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport)
  }

  /** Alterações só do metadata, já juntas por ficheiro (patches pela ordem das parts). */
  private metadataFileChanges(): FileChange[] {
    if (this.metadataDiffs.size === 0) return []
    return mergeFileChanges([...this.metadataDiffs.values()])
  }

  /**
   * Alterações que mandam no editor (T38, revisão): as visíveis do working
   * set mais as só do metadata onde este não tem entrada. Um ficheiro
   * mantido no working set continua fora também pela via do metadata:
   * `changes.find` procura em todas as entradas (incluindo as mantidas),
   * por isso o filtro aqui é contra essa lista toda, não só a visível.
   */
  /** Alterações que mandam no editor, agregadas pela runtime (T38/T42). */
  editorFileChanges(): FileChange[] {
    const visible = this.changes.visible()
    if (this.metadataDiffs.size === 0) return visible
    const metadataOnly = this.metadataFileChanges().filter((c) => !this.changes.find(c.file))
    return mergeEditorFileChanges(visible, metadataOnly)
  }

  /** Alteração só do metadata de um ficheiro (caminho em qualquer das formas conhecidas). */
  private metadataChangeFor(file: string): FileChange | undefined {
    if (!file || this.metadataDiffs.size === 0) return undefined
    return findFileChange(this.metadataFileChanges(), file)
  }

  /** Alteração de um ficheiro para o editor/`Ver diff`: working set primeiro, metadata depois. */
  /** Alteração de um ficheiro para editor/diff (runtime T42). */
  editorChangeFor(file: string): FileChange | undefined {
    return this.changes.find(file) ?? this.changes.get(file) ?? this.metadataChangeFor(file)
  }

  /** Esquece as entradas do metadata de um ficheiro (Manter/Desfazer dele). */
  private forgetMetadataFileChange(file: string): boolean {
    const target = this.metadataChangeFor(file)
    if (!target) return false
    const key = fileChangeKey(target.file)
    const lower = key.toLowerCase()
    let removed = false
    for (const [partId, change] of [...this.metadataDiffs]) {
      const k = fileChangeKey(change.file)
      if (k === key || k.toLowerCase() === lower) {
        this.metadataDiffs.delete(partId)
        removed = true
      }
    }
    return removed
  }

  /** Substitui as entradas do metadata de um ficheiro por `next` (ou as apaga, se `undefined`). */
  private replaceMetadataFileChange(file: string, next: FileChange | undefined): boolean {
    const removed = this.forgetMetadataFileChange(file)
    if (next) this.metadataDiffs.set(`metadata:${fileChangeKey(next.file)}`, next)
    return removed || next !== undefined
  }

  /**
   * Resolve o pedido inline mais antigo que já viu o seu `idle` com a
   * fotografia recebida (T60): UMA fotografia resolve SÓ esse pedido — a
   * mid-turn nunca resolve nada, e um segundo pedido entregue pelo dreno
   * da fila não acaba com o primeiro. O fim da volta já não abre o
   * separador de diff: as decorações/CodeLens do editor (T38) mostram a
   * alteração. Esta fotografia decide o reveal tardio (quando o metadata
   * não o deu durante a volta) e o aviso "não alterou", que só aparece
   * quando nem o metadata nem a fotografia (contra a base da entrega —
   * a fotografia é cumulativa da sessão) mostram qualquer mudança DESTA
   * volta.
   */
  private resolveInlineDiff(sessionID: string, files: readonly FileChange[]): void {
    const req = this.inlineRequests.takeOnSnapshot(sessionID)
    if (!req) return
    this.hideInlineWorking(req.id)
    const targetChange = this.inlineRequests.snapshotTargetChange(req, files)
    const metadataEdits = req.firstEditSeen || req.metadataFiles.length > 0
    const snapshotAny = this.inlineRequests.snapshotChangedAny(req, files)
    if (!metadataEdits && !snapshotAny) {
      void vscode.window.showInformationMessage("O OpenCode não alterou este ficheiro.")
    }
    // Reveal tardio: o metadata não pousou durante a volta (a fotografia só
    // chegou agora). O pedido já saiu do rastreador, por isso a revelação
    // usa a cópia resolvida — nunca lê de volta um registo removido.
    if (targetChange && !req.firstEditSeen) {
      void this.revealInlineChange(req, targetChange)
    }
  }

  /** Lista para o webview: caminho/contagens e, onde o patch já não bate, `undoDisabled`. */
  private uiChanges(): UiFileChange[] {
    // T69: no pruning here. `isReviewed` already requires the stored hash
    // to match the change as it is now, so a stale mark never shows; the
    // 50-session cap bounds the stored size. (Pruning on session change
    // used to delete every mark of the old session: the new list is
    // empty at that moment.) The store is read ONCE for the whole list —
    // the main and worktree runtimes share `workspaceState`, so there is
    // no per-runtime cache to go stale.
    const store = this.reviewedStore()
    // Server order is preserved in the payload; the webview groups tests
    // at the end from `isTest`. `reviewed` requires the hash to match.
    return this.changes.visible().map((c) => {
      const ui = toUiFileChange(
        c,
        this.beforeByKey.has(fileChangeKey(c.file)) && this.beforeByKey.get(fileChangeKey(c.file)) === undefined,
      )
      if (this.reviewedFor(c, store)) ui.reviewed = true
      if (isTestFile(c.file)) ui.isTest = true
      return ui
    })
  }

  /** Checkbox "Revisto" (T69): validates against the visible changes, stores the mark with its hash, republishes. */
  private setFileReviewed(file: unknown, reviewed: unknown): void {
    if (typeof file !== "string" || file.trim() === "" || typeof reviewed !== "boolean") return
    const sid = this.sessionID
    if (!sid) return
    const change = this.changes.visible().find((c) => fileChangeKey(c.file) === fileChangeKey(file))
      ?? this.changes.find(file)
    // The file must be a visible change of this session (no marks for
    // kept/undone/unknown files); absolute/relative tolerance via `find`.
    if (!change || !this.changes.isVisible(change.file)) return
    const result = setReviewed(this.reviewedStore(), sid, change, reviewed, { platform: process.platform })
    if (!result.changed) {
      this.postFileChanges()
      return
    }
    void this.context.workspaceState.update(REVIEWED_KEY, result.store)
    this.postFileChanges()
  }

  /** Pending diff-comment count of this conversation (T69), for the bar button and tests. */
  postDiffCommentCount(): void {
    const count = this.runtime.diffComments.countFor(this.diffCommentHost())
    this.post({ type: "diffComments", count })
  }

  /**
   * "Enviar comentários" from the bar (T69): one prompt through the
   * normal queue path. Threads clear ONLY when the send was accepted
   * or queued (`sendPromptText` → `true`) — a refused enqueue or a
   * failed delivery keeps the comments — and only
   * the threads THIS prompt included (a comment written while the send
   * waited must survive).
   */
  async sendDiffComments(): Promise<boolean> {
    if (this.sendingDiffComments) return false
    const comments = this.runtime.diffComments.commentsFor(this.diffCommentHost())
    if (comments.length === 0) return false
    const prompt = buildDiffCommentsPrompt(comments)
    if (prompt === "") return false
    this.sendingDiffComments = true
    try {
      const modelID = this.activeModelID ?? this.modelOptions()[0].modelID
      const accepted = await this.sendPromptText(prompt, modelID, this.effectiveAgentForSend(undefined))
      if (!accepted) {
        this.post({ type: "error", message: "Não foi possível enviar os comentários ao agente." })
        this.postDiffCommentCount()
        return false
      }
      this.runtime.diffComments.clearThreads(comments.map((c) => c.thread))
      this.postDiffCommentCount()
      return true
    } catch (err) {
      this.output.appendLine(`[chat] enviar comentários falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: "Não foi possível enviar os comentários ao agente." })
      this.postDiffCommentCount()
      return false
    } finally {
      this.sendingDiffComments = false
    }
  }

  /** Volta a enviar ao webview a fila de mensagens actual (T18); substitui a anterior. */
  private postQueue(): void {
    this.post({
      type: "queueChanged",
      items: this.messageQueue.list(),
      paused: this.messageQueue.paused,
    })
  }

  /**
   * Envia ao webview o uso actual da sessão (T15): tokens da última resposta
   * contra o limite do modelo em uso e custo acumulado. Os limites vêm do
   * catálogo de `config.providers`, lido uma vez por ligação (a mesma leitura
   * dos modelos do seletor, T26); se ainda não estiver (ou a leitura falhar),
   * sai sem percentagem em vez de bloquear o `step-finish` que despoletou a
   * chamada. A sessão/modelo são capturados já: uma leitura tardia não pode
   * pintar o uso de outra sessão.
   */
  private postUsage(): void {
    const bridge = this.bridge
    const sid = this.sessionID
    if (!sid) return
    const modelID = this.usageModelID
    const emit = (): void => {
      if (this.sessionID !== sid) return
      if (bridge && this.bridge !== bridge) return
      const limit = contextLimitFor(this.catalog?.contextLimits, modelID)
      this.post({ type: "contextUsage", usage: this.usage.snapshot(limit) })
    }
    if (this.catalog) {
      emit()
      return
    }
    void this.loadProviderCatalog(bridge).then(emit, emit)
  }

  /**
   * Lê (uma vez por ligação) o catálogo de `config.providers` — modelos e
   * limites da mesma resposta na bridge. Ao chegar: guarda-o, regista os
   * configurados em falta e reenvia a lista de modelos ao webview. Falha fica
   * no canal de saída e vale por catálogo vazio (a lista configurada e
   * modelos sem percentagem, como antes); a promessa em curso é partilhada,
   * por isso pedidos seguidos não repetem a leitura.
   */
  private loadProviderCatalog(
    bridge: IOpencodeBridge | undefined,
  ): Promise<ProviderCatalog> {
    void bridge
    return this.runtime.loadProviderCatalog()
  }

  /** T73: alias data changed — repaint pill and status bar tooltip. */
  onAliasesChanged(): void {
    this.postModelAliases()
    this.emitStatusBar()
  }

  /** O catálogo chegou/chamou-se: repõe modelos e esforço do activo (T26/T41). */
  onCatalogLoaded(): void {
    this.logMissingConfiguredModels()
    this.syncActiveModelWithList()
    this.postModels()
    // Com o catálogo vêm as variantes (T41): repõe o esforço do activo.
    this.postEffortChangedFor(this.activeModelID ?? this.modelOptions()[0].modelID)
  }
  /**
   * Liga (via runtime partilhada) e garante sessão própria a esta conversa.
   * A runtime é quem arranca o servidor e cria a bridge — uma só para todas
   * as conversas — e resolve a sessão inicial de cada uma (sidebar: a
   * guardada; separador: a sua, ou uma nova).
   */
  private ensureConnected(): Promise<void> {
    return this.runtime.ensureConnected(this)
  }

  /**
   * Sessão a retomar quando a ligação nasce: a da sidebar vem do
   * `workspaceState` (validada no servidor); a de um separador é a que o
   * anfitrião deu ao criá-lo (restaurado do serializador ou movido da
   * sidebar), ou a última sua depois de um restart. `undefined` = nova.
   */
  desiredInitialSession(): string | undefined {
    if (this.kind === "sidebar") {
      return this.context.workspaceState.get<string>(ACTIVE_SESSION_KEY)
    }
    return this.desiredSessionID
  }

  /**
   * Toma posse de uma sessão já resolvida pela runtime: reclama-a no
   * registo (recusa silenciosa se outra conversa já a tem — a runtime
   * escolhe então outra), posta o reset/estado e, se a sessão já existia
   * (guardada/restaurada), repõe o histórico e ressincroniza — o mesmo
   * caminho do `connect` original, agora por conversa.
   */
  async adoptSession(
    bridge: IOpencodeBridge,
    sid: string,
    restored: boolean,
    title?: string,
    origin?: QuickChatSessionOrigin,
  ): Promise<boolean> {
    if (this.disposed || this.runtime.bridge !== bridge) return false
    const owner = this.runtime.registry.ownerOf(sid)
    if (owner !== undefined && owner !== this.id && this.sessionID !== sid) return false
    if (title) this.sessionTitle = title
    this.setSessionID(sid)
    if (this.sessionID !== sid) return false
    // Quick chat (T60): só uma sessão NASCIDA aqui entra no conjunto próprio;
    // a adoptada/de outra conversa nunca é marcada (nunca se apaga ao fechar).
    if (origin === "created") this.noteQuickCreatedSession(sid)
    else if (!this.isQuickChat) this.runtime.unmarkQuickCreatedElsewhere(sid)
    this.busy = false
    this.post({ type: "sessionReset", sessionID: sid })
    this.postBookmarks()
    this.post({ type: "status", state: "ready" })
    this.setServerActivity("ready")
    if (restored) {
      await this.replayHistory(bridge, sid)
      if (this.runtime.bridge !== bridge || this.sessionID !== sid) return true
      await this.resync()
    }
    return true
  }

  /**
   * A ligação partilhada caiu (dispose da bridge no restart/saída do
   * servidor): esta conversa perde a sessão em memória — o estado da
   * conversa limpa-se todo pelo `setSessionID(undefined)` — e volta a
   * desligado na barra. A sessão no servidor não é tocada.
   */
  onBridgeLost(): void {
    this.setSessionID(undefined)
    this.busy = false
    // A lista de agentes era da ligação antiga (T52): cai com ela; a nova
    // leitura chega com a ligação seguinte (`postAgentsList` no `connect`).
    this.agentsList = undefined
    this.agentsPromise = undefined
    this.setServerActivity("off")
  }

  /**
   * Muda a sessão activa e, com ela, as permissões pendentes guardadas (as da
   * sessão anterior caem) e a propriedade no registo da runtime (T42): uma
   * sessão já de outra conversa não se reclama aqui (quem chama escolhe
   * outra); só a sidebar persiste a sua no `workspaceState` — a dos
   * separadores vive no estado serializado do painel. `undefined` (perda
   * da ligação) não apaga a guardada — só uma sessão nova a substitui.
   */
  private setSessionID(sid: string | undefined): void {
    const previous = this.sessionID
    // Mudar de sessão (ou perder a ligação) descarta as tarefas da anterior;
    // a nova lista chega por `todo.updated` ou pelo resync (`session.todo`).
    // As auto-respostas em curso são da sessão anterior: esquece-as também.
    if (sid !== previous) {
      this.todos = []
      // As alterações eram da sessão anterior (T20): caem com ela; a nova
      // lista chega pelo evento `session.diff` ou pelo resync (`resyncChanges`).
      this.changes.setSession(sid)
      // As decorações/CodeLens eram das alterações da sessão anterior (T38):
      // o gestor partilhado repinta-se da agregação (esta conversa já saiu).
      void this.runtime.editorChanges.refreshAll()
      this.diffBackfill.clear()
      // As alterações só do metadata eram também da sessão anterior (T38, revisão).
      this.metadataDiffs.clear()
      this.beforeByKey.clear()
      // T69: os comentários dos diffs eram da sessão anterior — caem com ela
      // (o host fica: a conversa continua, só a sessão mudou).
      this.runtime.diffComments.clearConversation(this.id)
      this.postFileChanges()
      this.autoReplied.clear()
      // Os provisórios por associar são da sessão anterior: trocá-la (ou
      // perder a ligação) descarta a fila do checkpoint ao vivo (T17).
      this.pendingUserMessages.setSession(sid)
      // T59: a pergunta lateral era um fork da sessão anterior: apaga-o e
      // fecha o cartão (sem ponte, a limpeza da ligação seguinte apaga-o).
      if (this.sideQuestions.forkSessionID !== undefined) {
        void this.sideQuestions.dismiss(this.bridge)
        this.post({ type: "sideQuestion", card: null })
      }
      // As mensagens em fila eram para a sessão anterior (T18): caem com ela.
      this.messageQueue.setSession(sid)
      this.postQueue()
      // O "a trabalhar…" e os pedidos inline (T60) eram da sessão anterior.
      this.hideAllInlineWorking()
      this.inlineRequests.clear()
      // T63: as tarefas em execução e a notificação armada eram da sessão
      // anterior: caem com ela (a nova lista chega pelo resync/histórico).
      this.runningTaskList = []
      this.post({ type: "runningTasks", tasks: [] })
      this.turnNotificationArmed = false
      this.turnAbortedByUser = false
      // O uso (tokens/custo) é da sessão anterior: a nova recomeça do zero e
      // o histórico reposto volta a enchê-lo.
      this.usage.reset()
      this.usageModelID = undefined
      // O tempo da pílula era o da sessão anterior (T35): a nova só o ganha
      // com a sua primeira mensagem (histórico reposto ou envio ao vivo).
      this.sessionStartedAt = undefined
      this.postSessionTime()
      // A variante ao vivo era da sessão anterior (T41): cai com ela.
      this.liveTurnVariant = undefined
      // C1: as mensagens digitadas eram da sessão anterior — nunca são
      // a intenção de um pedido desta sessão. A primeira mensagem
      // digitada da sessão nova volta a enchê-las (`deliverPrompt`).
      this.recentUserTexts = []
      // A revisão do plano era da sessão anterior (T56): cai com ela.
      this.planReviewState = undefined
      this.liveTurnAgent = undefined
      if (previous !== undefined) this.runtime.registry.release(this.id)
      if (sid !== undefined) {
        const claimed = this.runtime.registry.claim(this.id, sid)
        if (!claimed) {
          // Outra conversa já é dona: não se muda (o chamador trata).
          this.sessionID = previous
          return
        }
        if (this.kind === "panel" || this.kind === "quick") this.desiredSessionID = sid
      }
      if (sid === undefined) this.sessionTitle = undefined
    }
    this.sessionID = sid
    // T65: troca de sessão invalida classificações da sessão anterior.
    this.autoGeneration++
    this.pending.setSession(sid)
    if (sid !== undefined && this.kind === "sidebar") {
      void this.context.workspaceState.update(ACTIVE_SESSION_KEY, sid)
    }
    if (sid !== previous) {
      // T70: só com a sessão realmente mudada e já atribuída — o estilo parte
      // do guardado dela (ou "Padrão") e a linha de estado fotografa a
      // sessão nova (nunca a anterior, nem em corridas repetidas).
      this.postOutputStyle()
      this.requestStatusLine()
      this.runtime.notifySessionChanged(this)
    }
    // Quick chat (T60): uma conversa não-quick que acabou de adoptar esta
    // sessão tornou-a real — sai do conjunto próprio da quick chat criadora
    // e dos pendentes, para nunca ser apagada ao fechar aquela.
    if (sid !== undefined && !this.isQuickChat && sid !== previous) {
      this.runtime.unmarkQuickCreatedElsewhere(sid)
    }
  }

  /** Actualiza o título conhecido da sessão (anfitriões/runtime, T42). */
  noteSessionTitle(title: string | undefined): void {
    const cleanTitle = title?.trim() ? title.trim() : undefined
    if (this.sessionTitle === cleanTitle) return
    this.sessionTitle = cleanTitle
    this.requestStatusLine()
    if (this.sessionID) this.runtime.notifySessionChanged(this)
  }

  /** Pendentes conhecidas desta conversa (encaminhamento sem sessão, T42). */
  pendingPermissionIDs(): string[] {
    const sid = this.sessionID
    return sid ? this.pending.forSession(sid).map((r) => r.id) : []
  }
  /**
   * Volta a enviar ao webview as permissões ainda pendentes da sessão activa.
   * São pedidos que já cá estavam (reposição após recrear a vista/reconectar),
   * por isso vão sempre para o ecrã: a auto-aprovação só se aplica aos pedidos
   * que chegam depois de entrar em `acceptEdits`, nunca retroativamente.
   */
  private postPendingPermissions(): void {
    const sid = this.sessionID
    if (!sid) return
    for (const request of this.pending.forSession(sid)) {
      this.post({ type: "permission", request })
    }
  }

  /**
   * Deny-list check of auto mode (T65, pure core + host resolution): a hit
   * goes straight to the card and the classifier is never called. The
   * inside check resolves against `validationFolders()` with the
   * real-path resolver; a subagent request whose session belongs to
   * another directory asks (checked via `session.get` `directory`).
   */
  private async denyReasonFor(
    request: PermissionRequest,
    isSubagent: boolean,
  ): Promise<{ code: string; label: string } | undefined> {
    let otherDirectory = false
    if (isSubagent) {
      // A subagent request whose session belongs to another directory must
      // ask. When the directory cannot be read reliably (no bridge method,
      // empty result, throw), that is itself a reason to ask — never treat
      // an unreadable directory as "same directory".
      let dir: string | undefined
      try {
        const bridge = this.bridge
        dir = bridge?.sessionDirectory ? await bridge.sessionDirectory(request.sessionID) : undefined
      } catch {
        dir = undefined
      }
      const folders = this.validationFolders()
      if (typeof dir === "string" && dir !== "" && folders.length > 0) {
        const inside = makeInsideChecker(folders, process.platform, realPathResolver)
        otherDirectory = !inside(dir)
      } else {
        otherDirectory = true
      }
    }
    return autoDenyReason(
      {
        type: request.type,
        command: request.command,
        filepath: request.filepath,
        patterns: request.patterns,
      },
      {
        inside: makeInsideChecker(this.validationFolders(), process.platform, realPathResolver),
        platform: process.platform,
        resolver: realPathResolver,
        root: this.validationFolders()[0],
        subagentOtherDirectory: otherDirectory,
      },
    )
  }

  /** Short subject for the approval row (T65): type + first pattern/file/command head. */
  private autoSubject(request: PermissionRequest): string {
    const subject = requestSubject({
      type: request.type,
      command: request.command,
      filepath: request.filepath,
      patterns: request.patterns,
    })
    return subject !== "" ? subject : request.title
  }

  /** Mostra o cartão normal de um pedido ainda pendente (T65): nunca deixa um pedido sem dono quando a classificação é invalidada. */
  private showPermissionCardIfPending(request: PermissionRequest): void {
    if (this.bridge && this.pending.get(request.id) !== undefined) {
      this.post({ type: "permission", request })
    }
  }

  /**
   * C2: mostra já o cartão de TODOS os pedidos pendentes desta conversa
   * que ainda não foram respondidos à mão nem auto-respondidos. Chamado
   * quando o modo muda, no Parar e numa falha de classificação: o
   * utilizador nunca fica sem cartão até 30 s à espera de um veredicto
   * que já foi invalidado — e o veredicto tardio, ao chegar, NÃO faz
   * nada (a geração já mudou; ver `offerPermissionAuto`, que re-checa
   * geração/modo/stops e só mostra o cartão outra vez, nunca aprova nem
   * responde). O `pending` continua a ser a fonte: um pedido já
   * resolvido/respondido não volta.
   */
  private showPendingPermissionCards(): void {
    const sid = this.sessionID
    if (!sid || !this.bridge) return
    const answered = new Set<string>([...this.autoReplied, ...this.manualReplied])
    for (const request of pendingCardsToShow(this.pending.forSession(sid), answered)) {
      this.post({ type: "permission", request })
    }
  }

  /**
   * Auto mode (T65): deny list first, then the classifier session. `allow`
   * answers `once` — never `always` — after re-checking bridge, session,
   * pending state, mode and user stop. While judging, the request stays
   * in `pending`; a manual answer on a re-posted card wins (the
   * `manualReplied` set). Never answers twice (`autoReplied`).
   */
  private async offerPermissionAuto(
    request: PermissionRequest,
    isSubagent: boolean,
  ): Promise<void> {
    const bridge = this.bridge
    const sid = this.sessionID
    if (!bridge || !sid) {
      this.post({ type: "permission", request })
      return
    }
    const generation = this.autoGeneration
    const stopsBefore = this.hookStops
    const deny = await this.denyReasonFor(request, isSubagent)
    // Invalidated while deciding (mode/session/bridge changed or Stop):
    // never approve, but never strand the request either — the card shows.
    if (this.bridge !== bridge || this.sessionID !== sid || this.autoGeneration !== generation) {
      this.showPermissionCardIfPending(request)
      return
    }
    if (this.pending.get(request.id) === undefined || this.autoReplied.has(request.id) || this.manualReplied.has(request.id)) {
      return
    }
    if (deny) {
      this.output.appendLine(`[chat] auto: ${request.id} -> ask (${deny.code}: ${deny.label})`)
      this.postNotice("info", `Modo automático: ${request.type} ${this.autoSubject(request)} — pergunta (${deny.label}).`)
      this.post({ type: "permission", request })
      return
    }
    const model = this.parseModel(this.autoModeModelLabel())
    const cwd =
      this.validationFolders()[0] ?? this.runtime.worktreeRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? ""
    const verdict = await classifyPermission({
      bridge,
      request,
      providerID: model.providerID,
      modelID: model.modelID,
      cwd,
      recentUserMessages: [...this.recentUserTexts],
    })
    // Re-check everything before answering: same bridge, same session,
    // still pending, mode still `auto`, turn not stopped by the user. When
    // the classification was invalidated, the card was ALREADY shown at
    // the moment of invalidation (C2: mode change / Parar) — the late
    // verdict must do NOTHING here: no second card, no answer, no
    // re-posted notice. The only exception is a card that was never
    // shown because invalidation happened before the classifier even
    // started (the deny-check re-check above already covers that path
    // by posting once and returning).
    const invalidated =
      this.bridge !== bridge ||
      this.sessionID !== sid ||
      this.autoGeneration !== generation ||
      this.permissionMode !== "auto" ||
      this.hookStops !== stopsBefore
    if (invalidated) {
      return
    }
    if (this.pending.get(request.id) === undefined || this.autoReplied.has(request.id) || this.manualReplied.has(request.id)) {
      return
    }
    if (verdict.decision !== "allow") {
      this.output.appendLine(
        `[chat] auto: ${request.id} -> ask (${verdict.reason ?? "classificador"})`,
      )
      this.postNotice(
        "info",
        verdict.reason
          ? `Modo automático: ${request.type} ${this.autoSubject(request)} — pergunta (${verdict.reason}).`
          : `Modo automático: ${request.type} ${this.autoSubject(request)} — pergunta ao utilizador.`,
      )
      this.post({ type: "permission", request })
      return
    }
    this.autoReplied.add(request.id)
    try {
      await bridge.replyPermission(request.sessionID, request.id, "once")
      this.output.appendLine(
        `[chat] permissão ${request.type} permitida automaticamente: ${request.id} (${verdict.reason})`,
      )
      if (this.bridge === bridge && this.sessionID === sid) {
        this.postNotice(
          "info",
          `Permitido automaticamente: ${request.type} ${this.autoSubject(request)}: ${verdict.reason}`,
        )
        this.pending.resolve(request.id)
        this.autoReplied.delete(request.id)
        this.manualReplied.delete(request.id)
        this.post({ type: "permissionResolved", permissionID: request.id })
      }
    } catch (err) {
      this.autoReplied.delete(request.id)
      this.output.appendLine(`[chat] auto-resposta falhou: ${errorMessage(err)}`)
      if (this.bridge === bridge && this.sessionID === sid && this.pending.get(request.id) !== undefined) {
        this.post({ type: "permission", request })
      }
    }
  }

  /**
   * Mostra um pedido de permissão que acabou de chegar, ou auto-responde-lhe
   * quando o modo manda (`autoReply` em `src/core/permissions.ts`): em
   * `acceptEdits` só as `edit` levam `always`; `bash` nunca é aprovado
   * automaticamente. Só é chamado para eventos novos (`forward`) — a
   * reposição de pendentes (`postPendingPermissions`) mostra sempre o cartão.
   * T65: em `auto`, a ordem é hook > herança/autoReply > classificador > cartão.
   */
  private offerPermission(request: PermissionRequest): void {
    // T62: hook primeiro quando o ficheiro de hooks existe; ausente, o
    // caminho fica síncrono como hoje. A presença (stat) decide — nunca uma
    // cache fria, que saltava o primeiro deny depois do arranque.
    if (this.runtime.hookRunner.hasMatchingHookSync()) {
      void this.offerPermissionWithHook(request, (r) => this.offerPermissionAfterHook(r))
      return
    }
    this.offerPermissionAfterHook(request)
  }

  /**
   * Caminho pós-hook de um pedido desta sessão (T62): a lógica existente,
   * intacta — e, em `auto` (T65), o classificador depois da herança.
   */
  private offerPermissionAfterHook(request: PermissionRequest): void {
    const response = autoReply(this.permissionMode, request.type)
    if (response) {
      void this.autoReplyPermission(request, response)
      return
    }
    if (this.permissionMode === "auto") {
      void this.offerPermissionAuto(request, false)
      return
    }
    this.post({ type: "permission", request })
  }

  /**
   * Eventos da sessão temporária da captura de página (T68), chamados
   * antes do encaminhamento: os pedidos de permissão/pergunta dela
   * recusam-se sem cartão, para nunca bloquearem. Devolve `true` quando
   * o evento era da sessão temporária.
   */
  onScreenshotEvent(ev: BridgeEvent): boolean {
    const session = this.screenshotSession
    if (!session) return false
    if (ev.kind !== "permission" && ev.kind !== "question" && ev.kind !== "permissionResolved" && ev.kind !== "questionResolved") {
      return false
    }
    const sid =
      ev.kind === "permission" || ev.kind === "question"
        ? ev.request.sessionID
        : undefined
    if (sid !== session.sessionID) return false
    return session.onEvent(ev)
  }

  /**
   * Pedido com hook `PreToolUse` (T62, uma função para os dois tipos): corre
   * o hook e só depois decide (puro: `decidePermissionAfterHook`). `allow`
   * responde `once`; `deny` responde `reject` e mostra o motivo; qualquer
   * dúvida (erro, timeout, JSON inválido, nenhum hook que case ou possa
   * correr) cai no caminho pós-hook dado (`afterHook`), excepto `"changed"`
   * (ficheiro aprovado antes mas agora inválido/não aprovado), que mostra o
   * cartão normal directamente, sem autoReply nem heranças. **Stop premido
   * durante o hook**: um `deny` é ainda assim respondido (rejeitar é seguro;
   * o agente nunca fica à espera); tudo o resto mostra o cartão normal se o
   * pedido ainda estiver pendente e nunca passa pela auto-reposta. Enquanto
   * o hook corre o estado pode mudar — o servidor resolveu, a sessão/bridge
   * mudou, o utilizador respondeu à mão (`manualReplied`): verifica-se tudo
   * antes de responder e nunca se responde duas vezes. Quando o hook
   * responde, posta `permissionResolved` ao webview (para os dois tipos),
   * limpa `autoReplied` e resolve em `pending`, para o evento tardio do
   * servidor não deixar um cartão preso no ecrã. T65 chama aqui o seu
   * classificador.
   */
  private async offerPermissionWithHook(
    request: PermissionRequest,
    afterHook: (request: PermissionRequest) => void,
  ): Promise<void> {
    const bridge = this.bridge
    const sid = this.sessionID
    const isSubagent = request.sessionID !== sid
    if (!bridge || !sid) {
      afterHook(request)
      return
    }
    const stopsBefore = this.hookStops
    let verdict: Awaited<ReturnType<typeof this.runtime.hookRunner.preToolUseVerdict>>
    try {
      verdict = await this.runtime.hookRunner.preToolUseVerdict(request)
    } catch (err) {
      this.output.appendLine(
        `[chat] hook PreToolUse ${isSubagent ? "(subagente) " : ""}falhou: ${errorMessage(err)}`,
      )
      verdict = { kind: "ask" as const }
    }
    if (this.bridge !== bridge || this.sessionID !== sid) return
    if (this.pending.get(request.id) === undefined || this.autoReplied.has(request.id)) return
    // Resposta manual entretanto: o hook não responde (o utilizador já tem
    // o cartão; responder agora duplicaria).
    if (this.manualReplied.has(request.id)) return
    const stillPending = this.pending.get(request.id) !== undefined
    const decision = decidePermissionAfterHook({
      verdict,
      stoppedDuringHook: this.hookStops !== stopsBefore,
      stillPending,
    })
    if (decision === "showCard") {
      // Stop durante o hook (ou "changed" sem Stop cai abaixo em normalPath,
      // que também mostra o cartão sem autoReply): cartão normal, nunca a
      // auto-reposta/as heranças — para não aprovar às escondidas.
      if (stillPending) this.post({ type: "permission", request })
      return
    }
    if (decision === "answerAllow" || decision === "answerDeny") {
      const response = decision === "answerAllow" ? "once" : "reject"
      this.autoReplied.add(request.id)
      try {
        await bridge.replyPermission(request.sessionID, request.id, response)
        this.output.appendLine(
          `[chat] permissão ${request.type}${isSubagent ? " do subagente" : ""} ${verdict.kind} por hook PreToolUse: ${request.id}${verdict.kind === "deny" && "reason" in verdict && verdict.reason ? ` (${verdict.reason})` : ""}`,
        )
        this.pending.resolve(request.id)
        this.autoReplied.delete(request.id)
        this.manualReplied.delete(request.id)
        this.post({ type: "permissionResolved", permissionID: request.id })
        if (verdict.kind === "deny") {
          this.postNotice(
            "warning",
            verdict.reason
              ? `Hook recusou ${request.type}${isSubagent ? " do subagente" : ""}: ${verdict.reason}`
              : `Hook recusou ${request.type}${isSubagent ? " do subagente" : ""}.`,
          )
        }
      } catch (err) {
        this.autoReplied.delete(request.id)
        this.output.appendLine(
          `[chat] resposta do hook PreToolUse ${isSubagent ? "ao subagente " : ""}falhou: ${errorMessage(err)}`,
        )
        if (this.bridge === bridge && this.sessionID === sid && this.pending.get(request.id) !== undefined) {
          this.post({ type: "permission", request })
        }
      }
      return
    }
    if (verdict.kind === "changed") {
      // Ficheiro alterado desde a aprovação: cartão normal directo, sem
      // autoReply nem heranças (o agente pode ter desligado um deny).
      if (stillPending) this.post({ type: "permission", request })
      return
    }
    afterHook(request)
  }

  /**
   * Pedido de um subagente desta conversa (encaminhado pelo runtime). Os
   * subagentes herdam as permissões do pai: um "Permitir sempre" já dado
   * nesta conversa para o mesmo tipo e padrões aprova sem perguntar; depois
   * vale o modo da conversa (`autoReply`); senão o cartão aparece aqui, com
   * o nome do subagente, e a resposta vai para a sessão filha.
   */
  onSubagentPermission(request: PermissionRequest): void {
    const root = this.sessionID
    if (!root || !this.runtime.ancestry.isDescendantOf(request.sessionID, root)) return
    // T62: hook primeiro, com o pedido já em `pending` (senão perde-se na
    // recriação do webview enquanto o hook corre).
    if (this.runtime.hookRunner.hasMatchingHookSync()) {
      this.pending.add(request, true)
      void this.offerPermissionWithHook(request, (r) => this.onSubagentPermissionAfterHook(r))
      return
    }
    this.onSubagentPermissionAfterHook(request)
  }

  /**
   * Caminho pós-hook de um pedido de subagente (T62): herança/modo/cartão,
   * intactos — e, em `auto` (T65), o classificador depois da herança.
   */
  private onSubagentPermissionAfterHook(request: PermissionRequest): void {
    const root = this.sessionID
    if (!root) return
    const asked = request.patterns?.length ? request.patterns : (request.always ?? [])
    const inherited = this.runtime.grants.matches(root, request.type, asked)
      ? ("always" as const)
      : autoReply(this.permissionMode, request.type)
    if (inherited) {
      void this.replySubagentPermission(request, inherited)
      return
    }
    if (this.permissionMode === "auto") {
      this.pending.add(request, true)
      void this.offerPermissionAuto(request, true)
      return
    }
    this.pending.add(request, true)
    this.post({ type: "permission", request })
  }

  /** Responde sem perguntar a um pedido de subagente; se falhar, mostra o cartão. */
  private async replySubagentPermission(request: PermissionRequest, response: "always"): Promise<void> {
    if (this.autoReplied.has(request.id)) return
    const bridge = this.bridge
    if (!bridge) return
    this.autoReplied.add(request.id)
    try {
      await bridge.replyPermission(request.sessionID, request.id, response)
      this.output.appendLine(
        `[chat] permissão ${request.type} do subagente ${request.subagent ?? request.sessionID} aprovada (herdada da conversa): ${request.id}`,
      )
    } catch (err) {
      this.autoReplied.delete(request.id)
      this.output.appendLine(`[chat] auto-resposta à permissão do subagente falhou: ${errorMessage(err)}`)
      this.pending.add(request, true)
      this.post({ type: "permission", request })
    }
  }

  /**
   * Auto-responde a um pedido de permissão uma só vez. Se a resposta falhar,
   * o pedido volta a aparecer no chat para decisão manual — a sessão nunca
   * fica presa à espera de uma resposta que ninguém viu falhar.
   */
  private async autoReplyPermission(request: PermissionRequest, response: "always"): Promise<void> {
    if (this.autoReplied.has(request.id)) return
    const bridge = this.bridge
    if (!bridge || this.sessionID !== request.sessionID) {
      this.post({ type: "permission", request })
      return
    }
    this.autoReplied.add(request.id)
    try {
      await bridge.replyPermission(request.sessionID, request.id, response)
      if (this.bridge === bridge && this.sessionID === request.sessionID) {
        this.output.appendLine(
          `[chat] permissão ${request.type} aprovada automaticamente (Aceitar edições): ${request.id}`,
        )
        // Tira já do mapa: o `permission.replied` a seguir também resolve (sem efeito).
        this.pending.resolve(request.id)
      }
    } catch (err) {
      this.autoReplied.delete(request.id)
      this.output.appendLine(`[chat] auto-resposta à permissão falhou: ${errorMessage(err)}`)
      if (this.bridge === bridge && this.sessionID === request.sessionID) {
        this.post({ type: "error", message: `Não foi possível aprovar automaticamente: ${errorMessage(err)}` })
        this.post({ type: "permission", request })
      }
    }
  }

  /**
   * Muda o modo de permissão (seletor/`Shift+Tab` do webview, ou `/plan` e
   * `/build`): fica só em memória (cada arranque da extensão volta a `ask`),
   * confirma ao webview com `modeChanged` e mantém o agente em sincronia —
   * `plan` põe o agente `plan`, sair de `plan` volta ao agente activo da
   * conversa (T52; `build` quando nenhum foi escolhido). Entrar em
   * `acceptEdits` NÃO aprova os pedidos `edit` que já estão pendentes: essas
   * continuam à frente do utilizador para ele responder; a auto-aprovação só
   * vale para os pedidos que chegarem a partir daqui.
   */
  private setPermissionMode(mode: PermissionMode): void {
    const previous = this.permissionMode
    if (mode === "plan" && previous !== "plan") this.modeBeforePlan = previous
    this.permissionMode = mode
    // T65: entering/leaving `auto` invalidates classifications in flight;
    // entering `auto` never approves requests already on screen (they stay
    // in `pending` for the user, exactly like entering `acceptEdits`).
    if (mode !== previous) {
      this.autoGeneration++
      // C2: sair de `auto` mostra já o cartão dos pendentes (sem esperar
      // até 30 s pelo classificador); o veredicto tardio não faz nada.
      if (previous === "auto") this.showPendingPermissionCards()
    }
    this.output.appendLine(`[chat] modo de permissão: ${mode}`)
    this.post({ type: "modeChanged", mode })
    if (mode === "plan" && previous !== "plan") {
      this.post({ type: "agentChanged", agent: "plan" })
    } else if (previous === "plan" && mode !== "plan") {
      this.post({ type: "agentChanged", agent: this.activeAgent() })
    }
  }

  // ---------- Ações ----------

  /** Host da memória/regras (T66) desta conversa: erros no chat, log no canal. */
  private memoryHost(): MemoryHost {
    return {
      postError: (message) => this.post({ type: "error", message }),
      log: (line) => this.output.appendLine(line),
      restartServer: () => this.runtime.restart(),
      serverInstructions: async () => {
        const bridge = this.bridge
        if (!bridge?.serverInstructions) return []
        return bridge.serverInstructions()
      },
      // T67: numa conversa de worktree, a raiz dela em vez da pasta do workspace.
      folders: () => this.validationFolders().map((fsPath) => ({ uri: vscode.Uri.file(fsPath), fsPath })),
    }
  }

  /**
   * Nota de memória rápida (T66, Claude Code `#`): uma mensagem de uma só
   * linha começada por `#` (não `#123`, não `##`, não `#` sozinha) nunca é
   * enviada ao agente nem entra em fila — mesmo com o agente ocupado — e
   * não consome os chips do compositor. A decisão é tomada aqui, em
   * `send()`, e não só no webview: cancelar ou falhar a escrita devolve o
   * texto ao compositor (`restoreDraft`, só se ele estiver vazio).
   */
  private async handleQuickMemory(originalText: string): Promise<boolean> {
    const parsed = parseQuickMemory(originalText)
    if (parsed.kind !== "memory") return false
    const host = this.memoryHost()
    try {
      const result = await runQuickMemory(host, parsed.text)
      if (this.disposed) return true
      if (result.kind === "saved") {
        if (result.createdNotes) {
          await offerAddRuleToInstructions(
            host,
            host.folders()[0],
            ".opencode/rules/notes.md",
          )
        }
        return true
      }
      if (result.kind === "failed") {
        this.output.appendLine(`[memory] nota rápida falhou: ${result.message}`)
        this.post({ type: "error", message: result.message })
        if (result.noteInDocument) return true
      }
      // Cancel/failed: the text goes back to the composer (only if empty).
      this.post({ type: "restoreDraft", text: originalText })
      return true
    } catch (err) {
      this.output.appendLine(`[memory] nota rápida falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: "Não foi possível guardar a nota." })
      this.post({ type: "restoreDraft", text: originalText })
      return true
    }
  }

  private async send(
    text: string,
    modelID: string,
    agent: AgentName,
    delivery?: SendDelivery,
  ): Promise<void> {
    // Nota rápida (`#…`, T66): decidida na extensão, antes de qualquer
    // fila — nunca é enfileirada nem consome chips, mesmo ocupado.
    if (await this.handleQuickMemory(text)) return
    // T62: a fotografia dos chips tira-se na submissão, antes dos hooks —
    // durante um hook de 30 s o utilizador pode anexar chips para a
    // mensagem seguinte, e eles não podem ir com esta. Com bloqueio, falha
    // ou envio descartado, texto e chips voltam ao compositor (sem
    // duplicar o que entretanto entrou).
    const submittedSessionID = this.sessionID
    const submittedStops = this.hookStops
    const snapshot = [...this.chips.values()].map((c) => ({ ...c }))
    for (const item of snapshot) this.chips.delete(item.chip.id)
    this.postChips()
    this.hookActivity++
    // Ligar PRIMEIRO, antes dos hooks (round 3): sem sessão/bridge na
    // submissão, a primeira mensagem era sempre "descartada" depois de os
    // hooks ligarem. `ensureConnected` pode falhar — nesse caso, como
    // antes, o erro é o do envio normal (texto e chips voltam).
    try {
      await this.ensureConnected()
    } catch (err) {
      this.output.appendLine(`[chat] envio falhou: ${errorMessage(err)}`)
      this.restoreComposerAfterBlock(text, snapshot)
      this.postSendError(err)
      return
    }
    // Bridge DEPOIS de ligar: é contra isto que se compara a bridge que
    // houver depois dos hooks. Uma sessão indefinida na submissão aceita a
    // que a ligação deu (decisão pura em `maySubmissionGoOut`).
    const bridgeAfterConnect = this.bridge
    // Hooks UserPromptSubmit/SessionStart correm antes de qualquer entrega
    // (serializado por conversa); com bloqueio, texto e chips voltam ao
    // compositor e nada é enviado nem abortado. O contador de Stop tira-se
    // na submissão, para o Parar cancelar também quem espera na cadeia.
    const run = this.hookSubmitChain.then(() =>
      this.sendWithHooks(text, modelID, agent, delivery, snapshot, {
        submittedSessionID,
        submittedStops,
        bridgeAfterConnect,
      }),
    )
    this.hookSubmitChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  private async sendWithHooks(
    text: string,
    modelID: string,
    agent: AgentName,
    delivery: SendDelivery | undefined,
    snapshot: readonly ChipWithPart[],
    submitted: { submittedSessionID: string | undefined; submittedStops: number; bridgeAfterConnect: IOpencodeBridge | undefined },
  ): Promise<void> {
    const { submittedSessionID, submittedStops, bridgeAfterConnect } = submitted
    const hookContext = await this.runSubmitHooks(text)
    if (hookContext === "blocked") {
      this.restoreComposerAfterBlock(text, snapshot)
      return
    }
    // Depois dos hooks (round 3): a sessão da submissão manda (indefinida =
    // aceita a que a ligação deu; definida e outra agora = descartar), o
    // Stop premido desde a submissão descarta, e a bridge compara-se entre
    // "depois de ligar" e "depois dos hooks". Uma segunda submissão ou um
    // dreno da fila não descartam (nunca tocam `hookStops`). Texto e chips
    // voltam ao compositor quando descarta.
    if (
      !maySubmissionGoOut({
        submittedSessionID,
        currentSessionID: this.sessionID,
        stoppedSinceSubmission: this.hookStops !== submittedStops,
      }) ||
      this.bridge !== bridgeAfterConnect
    ) {
      this.output.appendLine("[chat] envio descartado depois dos hooks: a conversa mudou entretanto")
      this.restoreComposerAfterBlock(text, snapshot)
      return
    }
    const items: ChipWithPart[] = [...snapshot]
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) throw new Error("Sem ligação ao servidor OpenCode.")
      // Parts finais (T62, ponto único): chips da submissão, contexto dos
      // hooks, texto do utilizador. O contexto vai como part sintética
      // separada: excluída do histórico/edit/export mas visível ao modelo.
      const parts: PromptPart[] = [
        ...items.flatMap((i) => [i.part, ...(i.extraParts ?? [])]),
        ...(hookContext ? [{ type: "text" as const, text: hookContext, synthetic: true }] : []),
        ...(text ? [{ type: "text" as const, text }] : []),
      ]
      if (parts.length === 0) {
        this.restoreComposerAfterBlock(text, snapshot)
        return
      }
      // Esforço do modelo do envio, resolvido já (T41): se a mensagem ficar
      // em fila (T18), leva a variante captada aqui, não a do modelo activo
      // quando ela for entregue.
      const sendVariant = this.variantForModel(modelID)
      // Agente efectivo (T52): o do input quando é um primário conhecido;
      // um nome antigo guardado na vista (agente apagado depois) cai para
      // o activo da conversa, e o modo `plan` continua a mandar.
      const effectiveAgent = this.effectiveAgentForSend(agent)
      const entry: QueuedSend = {
        id: randomUUID(),
        sessionID: sid,
        text,
        modelID,
        agent: effectiveAgent,
        ...(sendVariant ? { variant: sendVariant } : {}),
        chips: items.map((i) => i.chip),
        parts,
        chipParts: items.map((i) => ({ ...i })),
      }
      // Enviar à mão retoma a fila pausada por um erro (revisão T18): a pausa
      // levanta já. A mensagem nova não salta ninguém — com fila à frente
      // entra no fim dela, como sempre — e o dreno abaixo é quem arranca,
      // com a mais antiga primeiro; com a fila vazia vai directa.
      if (this.messageQueue.paused) this.messageQueue.resume()
      // Entrega com o agente ocupado (T55): `steer` entrega já a meio da
      // volta (a sonda confirmou que o servidor aceita o `prompt_async` a
      // meio da volta e o responde quando a tool actual acaba) e
      // `stopAndSend` aborta a volta actual — sem limpar a fila, porque o
      // abort aqui é do utilizador que quer enviar já, não um "parar tudo" —
      // e envia logo a seguir (a sonda confirmou que o prompt é aceite logo
      // após o abort e que a mensagem parcial fica no histórico). Com a
      // fila à frente, `steer` cai para `queue` (ninguém salta ninguém) e só
      // `stopAndSend` continua a valer; idle, tudo é envio directo abaixo.
      const resolvedDelivery = resolveSendDelivery(delivery, this.busy, this.messageQueue.size)
      if (resolvedDelivery === "stopAndSend") {
        // Entrega directa, à frente da fila: a fila só volta a drenar no
        // `idle` desta mensagem. Se o abort falhar, a volta continua e a
        // mensagem segue o caminho normal abaixo (fica em fila).
        if (await this.abortAndWaitIdle(bridge, sid)) {
          if (this.bridge !== bridge || this.sessionID !== sid) {
            this.restoreComposerAfterBlock(text, snapshot)
            return
          }
          await this.deliverPrompt(bridge, sid, entry)
          this.consumeSessionHookContext(sid)
          this.refreshImplicitContext()
          this.post({ type: "redoAvailable", available: false })
          return
        }
      } else if (resolvedDelivery === "steer") {
        // Entrega directa a meio da volta: sem tocar na fila (está vazia,
        // por construção do `resolveSendDelivery`).
        await this.deliverPrompt(bridge, sid, entry)
        this.consumeSessionHookContext(sid)
        this.refreshImplicitContext()
        this.post({ type: "redoAvailable", available: false })
        return
      }
      // Com o agente ocupado (ou com fila à frente, T18) a mensagem entra na
      // fila tal como está escrita — texto, modelo, agente e a fotografia
      // dos chips da submissão — e só ganha bolha quando for enviada ao
      // passar a idle (`drainQueue`).
      if (shouldQueueMessage(this.busy, this.messageQueue.size)) {
        if (this.messageQueue.enqueue(entry)) {
          this.consumeSessionHookContext(sid)
          // Os chips foram para a fila: a sugestão implícita volta para a
          // mensagem seguinte à espera de um clique (T21).
          this.refreshImplicitContext()
          this.postQueue()
          // Sem estar ocupado (fila que estava parada e foi retomada pelo
          // envio), a mais antiga arranca já; ocupado, é no-op e o próximo
          // `idle` a envia.
          void this.drainQueue()
        } else {
          this.restoreComposerAfterBlock(text, snapshot)
        }
        return
      }
      await this.deliverPrompt(bridge, sid, entry)
      this.consumeSessionHookContext(sid)
      // Os chips foram na mensagem: a sugestão implícita volta (T21).
      this.refreshImplicitContext()
      // Mensagem nova depois de um revert: a conversa segue outro ramo e o
      // "Refazer" (T17) deixa de fazer sentido nesta vista.
      this.post({ type: "redoAvailable", available: false })
    } catch (err) {
      this.output.appendLine(`[chat] envio falhou: ${errorMessage(err)}`)
      this.restoreComposerAfterBlock(text, snapshot)
      this.postSendError(err)
    }
  }

  /**
   * Comando shell do utilizador (T48, modo `!`): valida de novo (a webview
   * já normalizou com a cópia de `core/shell.ts`, mas o protocolo não é
   * fronteira de confiança), monta a entrada em fila com a bolha
   * `! <comando>` e entrega-a como as outras mensagens: directa se a
   * sessão estiver idle ou em fila (T18) se estiver ocupada — a sonda
   * T48 confirmou que o servidor 1.19.6 rejeita `shell` a meio de uma
   * volta com `SessionBusyError`, por isso não há envio mid-turn. Sem
   * prompt de permissão e sem correr nada no host: só `session.shell`
   * na bridge (`runShell`).
   */
  private async sendShell(rawCommand: string, modelID: string, agent: AgentName): Promise<void> {
    const parsed = parseShellInput(rawCommand)
    if (parsed.kind === "empty") {
      this.post({ type: "error", message: "Escreve um comando depois de ! (ex.: !ls)." })
      return
    }
    if (parsed.kind === "too-long") {
      this.post({ type: "error", message: "Comando de shell demasiado longo." })
      return
    }
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) throw new Error("Sem ligação ao servidor OpenCode.")
      if (!bridge.runShell) throw new Error("O servidor não suporta comandos de shell.")
      const bubble = shellBubbleText(parsed.command)
      const entry: QueuedSend = {
        id: randomUUID(),
        sessionID: sid,
        text: bubble,
        modelID,
        agent,
        chips: [],
        parts: [{ type: "text", text: bubble }],
        shellCommand: parsed.command,
      }
      // Como no `send`: entregar à mão retoma uma fila pausada por erro.
      if (this.messageQueue.paused) this.messageQueue.resume()
      if (shouldQueueMessage(this.busy, this.messageQueue.size)) {
        if (this.messageQueue.enqueue(entry)) {
          this.postQueue()
          void this.drainQueue()
        }
        return
      }
      await this.deliverPrompt(bridge, sid, entry)
      this.post({ type: "redoAvailable", available: false })
    } catch (err) {
      this.output.appendLine(`[chat] envio do comando shell falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: errorMessage(err) })
      this.post({ type: "status", state: "error", message: errorMessage(err) })
    }
  }

  /**
   * Envia de facto uma mensagem já preparada (directa do `send` ou vinda da
   * fila, T18): bolha otimista com id provisório à espera do id real
   * (`userMessage` da bridge, T17) e `prompt` no servidor. Não mexe nos
   * chips actuais do input — no envio directo quem os limpa é o `send`
   * depois do sucesso; nas da fila já foram consumidos ao entrar na fila.
   * Se o servidor recusar, descarta o provisório (nunca vai ter id real e
   * não pode roubar a associação da mensagem seguinte, T17), repõe `busy` a
   * falso e lança: quem chama mostra o erro.
   *
   * Um envio inline (T22, com `inlineFileCandidates`) regista aqui a espera
   * do diff do ficheiro-alvo — é neste momento, e só nele, que a volta
   * começa, mesmo que tenha esperado em fila; se o servidor recusar a
   * entrega, a espera cancela-se com o resto.
   *
   * Inline (T60): no mesmo momento nasce também o pedido rastreado com a
   * âncora do editor (ficheiro/linha/coluna fotografados pelo chamador em
   * `entry.inlineAnchor`) e o "a trabalhar…" aparece. Edições de voltas
   * anteriores no mesmo ficheiro nunca contam como a primeira desta volta.
   */
  private async deliverPrompt(
    bridge: IOpencodeBridge,
    sid: string,
    entry: QueuedSend,
    fromStop = false,
  ): Promise<void> {
    // T62: um envio do utilizador repõe o contador do `Stop`; a volta fica
    // armada para o `Stop` no primeiro `idle` real. O reenvio do próprio
    // `Stop` (`fromStop`) não repõe — é ele que o contador limita. Os
    // comandos `!` não armam o Stop: são do utilizador, sem turno do agente.
    // Cada entrega sobe a actividade: um hook em curso fica obsoleto.
    this.hookActivity++
    if (!fromStop) this.stopCountInRow = 0
    this.stopTurnAborted = false
    this.stopArmed =
      entry.shellCommand !== undefined
        ? undefined
        : { sessionID: sid, modelID: entry.modelID, agent: entry.agent, variant: entry.variant }
    const tempID = randomUUID()
    // A meio de uma volta (T55) uma falha só diz respeito a esta mensagem:
    // a volta que estava a correr continua e o estado dela é reposto.
    const steering = this.busy
    const previousVariant = this.liveTurnVariant
    const previousAgent = this.liveTurnAgent
    this.pendingUserMessages.add(tempID, sid)
    // T65/C1: últimas mensagens digitadas do utilizador, para o
    // classificador de auto mode. Só texto DIGITADO conta (decisão pura
    // `isTypedUserText`): shell (`!…`), continuações do hook Stop
    // (`fromStop`), prompts sintéticos da extensão (`entry.synthetic`:
    // plano, inline/código, teste) e vazios ficam de fora — o contexto
    // do hook (`additionalContext`) vai em parts sintéticas separadas e
    // nunca é o `entry.text`, por isso também nunca entra aqui.
    if (
      isTypedUserText({
        text: entry.text,
        shell: entry.shellCommand !== undefined,
        fromStop,
        synthetic: entry.synthetic === true,
      })
    ) {
      this.recentUserTexts = appendRecentUserText(this.recentUserTexts, entry.text)
    }
    // Primeira mensagem da sessão: o tempo da pílula começa já (T35), antes
    // de a bolha chegar ao webview.
    this.noteFirstUserMessage()
    this.userBubbleChips.set(tempID, entry.chips.map((c) => ({ ...c })))
    this.post({ type: "userMessage", id: tempID, text: entry.text, chips: entry.chips })
    this.busy = true
    // T63: envio novo arma a notificação do fim da volta (se o servidor não
    // confirmar com busy, o primeiro idle repete e não notifica duas vezes).
    this.turnNotificationArmed = true
    if (!steering) this.turnAbortedByUser = false
    this.post({ type: "status", state: "busy" })
    // A conversa avançou: a barra do plano anterior (T56) sai.
    if (this.planReviewState) {
      this.planReviewState = undefined
      this.postPlanReview()
    }
    // Inline (T60): a volta começa aqui, na entrega — a decoração
    // "a trabalhar…" só nasce agora, nunca quando a mensagem entra na fila.
    // A base é a fotografia cumulativa conhecida agora (working set):
    // a `session.diff` é cumulativa da sessão, por isso o fim da volta só
    // conta o que difere desta base.
    const inlineRequestID = entry.inlineAnchor
      ? this.inlineRequests.start(sid, entry.inlineAnchor, this.changes.all())
      : undefined
    if (inlineRequestID !== undefined && entry.inlineAnchor) {
      this.showInlineWorking(inlineRequestID, entry.inlineAnchor)
    }
    // "provider/modelo" (ex.: "gateway/executor"); sem "/" usa o provider predefinido
    const parsed = this.parseModel(entry.modelID)
    // A resposta que vem é deste modelo: é contra o limite dele que o
    // cabeçalho (T15) mede os tokens do próximo `step-finish`.
    this.usageModelID = `${parsed.providerID}/${parsed.modelID}`
    // Variante desta volta (T41): carimba os `step-finish` que chegarem ao
    // vivo, para a linha de total do turno a mostrar (T36).
    this.liveTurnVariant = entry.variant
    // Agente desta volta (T56): o `idle` só mostra a barra do plano quando
    // a volta correu com o agente `plan`.
    this.liveTurnAgent = entry.agent
    // Regras com globs (T66): casadas aqui, quando o prompt sai mesmo —
    // cobre directos e enfileirados; nunca para shell. As parts sintéticas
    // vão entre os chips e o texto do utilizador, sem mutar `entry.parts`
    // (uma falha pode repetir o envio). Falha de leitura nunca bloqueia.
    let selectedRules: SelectedRule[] = []
    if (entry.shellCommand === undefined) {
      try {
        selectedRules = rulesForPrompt({
          chips: entry.chips,
          parts: entry.parts,
          userText: entry.text,
          host: this.memoryHost(),
          alreadySent: this.ruleTracker.sentFor(sid),
        })
      } catch (err) {
        this.output.appendLine(`[memory] regras falharam (ignorado): ${errorMessage(err)}`)
        selectedRules = []
      }
    }
    const promptParts: PromptPart[] =
      selectedRules.length > 0
        ? (withRuleParts(entry.parts, selectedRules.map(rulePartText), entry.text) as PromptPart[])
        : entry.parts
    try {
      // Comando shell (T48): `runShell` em vez de `prompt` — a bolha já vai
      // como `! <comando>` e a saída chega como a part `bash` concluída.
      if (entry.shellCommand !== undefined) {
        if (!bridge.runShell) throw new Error("O servidor não suporta comandos de shell.")
        await bridge.runShell(sid, entry.shellCommand, entry.agent, {
          providerID: parsed.providerID,
          modelID: parsed.modelID,
        })
      } else {
        this.staleIdleUntil = Date.now() + 5000
        // T70: o estilo activo vai como `system` em TODO prompt (incl. fila,
        // steering, reenvio editado, plano e inline — todos passam aqui);
        // comandos shell não são prompts e ficam de fora. O corpo do estilo
        // personalizado lê-se agora (edição vale já); sumido, cai ao Padrão.
        const system = await this.styleSystemInstruction(sid)
        await bridge.prompt(sid, {
          parts: promptParts,
          providerID: parsed.providerID,
          modelID: parsed.modelID,
          agent: entry.agent,
          ...(entry.variant ? { variant: entry.variant } : {}),
          ...(system ? { system } : {}),
        })
        // Só depois de o servidor aceitar: as regras contam como enviadas
        // nesta sessão (uma falha de envio pode repetir a mensagem, T66).
        if (selectedRules.length > 0) this.ruleTracker.record(sid, selectedRules)
      }
    } catch (err) {
      // T62: a volta recusada não corre `Stop`.
      this.stopArmed = undefined
      this.staleIdleUntil = 0
      // Se a volta anterior acabou entretanto, `busy` já está a `false`.
      const stillRunning = steering && this.busy
      this.liveTurnVariant = stillRunning ? previousVariant : undefined
      this.liveTurnAgent = stillRunning ? previousAgent : undefined
      this.pendingUserMessages.discard(tempID)
      if (inlineRequestID !== undefined) {
        this.hideInlineWorking(inlineRequestID)
        this.inlineRequests.cancel(inlineRequestID)
      }
      this.busy = stillRunning
      throw err
    }
  }

  /**
   * Pára a volta actual e espera pelo `idle` dela ("Parar e enviar", T55).
   * Sem a espera, o `idle` tardio do abort marcava a volta nova como
   * acabada e drenava a fila por cima dela. Devolve `false` quando o abort
   * falhou (a volta continua). O limite de 5 s cobre um `idle` que não
   * chegue: o servidor aceita o prompt logo a seguir ao abort.
   */
  private async abortAndWaitIdle(bridge: IOpencodeBridge, sid: string): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const idle = new Promise<void>((resolve) => {
      this.abortHandoff = resolve
      timer = setTimeout(resolve, 5000)
    })
    this.staleIdleUntil = 0
    // T63: "Parar e enviar" também é um abort do utilizador — a volta parada não notifica.
    this.turnAbortedByUser = true
    try {
      await bridge.abort(sid)
      await idle
      return true
    } catch (err) {
      this.output.appendLine(`[chat] abort antes de "Parar e enviar" falhou: ${errorMessage(err)}`)
      return false
    } finally {
      if (timer) clearTimeout(timer)
      this.abortHandoff = undefined
    }
  }

  /** Erro de um envio: mostra-o e, se a volta anterior continua, repõe "a trabalhar". */
  private postSendError(err: unknown): void {
    this.post({ type: "error", message: errorMessage(err) })
    this.post(
      this.busy
        ? { type: "status", state: "busy" }
        : { type: "status", state: "error", message: errorMessage(err) },
    )
  }

  /**
   * "Enviar agora" de um item em fila (T55): tira o item da fila e entrega-o
   * já — como steer quando a conversa está ocupada (o servidor aceita o
   * `prompt_async` a meio da volta; sonda T55) ou directo quando idle.
   * Levanta a pausa de erro como qualquer envio à mão. Sem item (já enviado
   * ou removido) não faz nada.
   */
  private async sendQueuedNow(id: string): Promise<void> {
    const queued = this.messageQueue.get(id)
    if (!queued) return
    // O servidor recusa `shell` a meio de uma volta (`SessionBusyError`).
    if (this.busy && queued.shellCommand !== undefined) {
      this.post({
        type: "error",
        message: "Um comando de shell só corre quando o agente acabar. Fica em fila.",
      })
      return
    }
    let taken: { entry: QueuedSend; index: number } | undefined
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) throw new Error("Sem ligação ao servidor OpenCode.")
      const index = this.messageQueue.indexOf(id)
      const entry = this.messageQueue.take(id)
      if (!entry) return
      taken = { entry, index }
      if (this.messageQueue.paused) this.messageQueue.resume()
      this.postQueue()
      await this.deliverPrompt(bridge, sid, entry)
      this.post({ type: "redoAvailable", available: false })
    } catch (err) {
      this.output.appendLine(`[chat] envio imediato da fila falhou: ${errorMessage(err)}`)
      // A mensagem não saiu: volta ao lugar dela, com a fila em pausa.
      if (taken && this.messageQueue.restore(taken.entry, taken.index)) {
        if (!this.busy) this.messageQueue.pause()
        this.postQueue()
      }
      this.postSendError(err)
    }
  }

  /**
   * "Editar" de um item em fila (T55): tira o item da fila e devolve o texto
   * e os chips ao compositor (`queuedEdit`). Os chips já foram consumidos do
   * input ao entrar em fila (T18), por isso voltam a entrar como chips
   * normais (mesmos ids, mesmas parts) — o envio seguinte ao editar usa-os.
   * Itens de shell (`!…`) voltam como texto `! comando` no input.
   */
  private editQueued(id: string): void {
    const entry = this.messageQueue.take(id)
    if (!entry) return
    this.postQueue()
    for (const item of entry.chipParts ?? []) {
      this.chips.set(item.chip.id, { ...item, chip: { ...item.chip } })
    }
    this.postChips()
    this.post({ type: "queuedEdit", text: entry.text, chips: entry.chips.map((c) => ({ ...c })) })
  }

  /**
   * Envia a mensagem mais antiga em fila, se a sessão estiver idle (T18) e a
   * fila não estiver pausada por um erro (revisão T18): um erro de quota
   * cancela o pedido e a bridge manda logo a seguir um `idle` — sem esta
   * guarda, a mensagem seguinte era drenada para o mesmo modelo esgotado.
   * É chamada quando o estado passa a `idle` (`onEvent`) e no fim do
   * `resync` (o agente pode ter terminado durante uma desconexão). Só uma
   * de cada vez — a seguinte espera pelo próximo `idle`. Falha ao enviar
   * mostra o erro e deixa o resto da fila como está, sem tentar a seguinte
   * em cadeia; um envio novo com fila à frente volta a entrar no fim (e um
   * envio à mão é também quem retoma uma fila pausada).
   */
  private async drainQueue(): Promise<void> {
    if (this.drainingQueue || this.busy || this.messageQueue.paused) return
    const bridge = this.bridge
    const sid = this.sessionID
    if (!bridge || !sid) return
    const entry = this.messageQueue.takeNext()
    if (!entry) return
    this.drainingQueue = true
    this.postQueue()
    try {
      await this.deliverPrompt(bridge, sid, entry)
      if (this.bridge === bridge && this.sessionID === sid) {
        this.post({ type: "redoAvailable", available: false })
      }
    } catch (err) {
      this.output.appendLine(`[chat] envio da fila falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: errorMessage(err) })
      this.post({ type: "status", state: "error", message: errorMessage(err) })
    } finally {
      this.drainingQueue = false
    }
  }

  /**
   * Slash commands (T11). `/new`/`/sessions` reusam T10; `/plan`/`/build` mudam
   * o modo/agente (T14, `setPermissionMode`); `/model` abre um QuickPick (ou escolhe pelos
   * argumentos); `/tools` (T39) é local e só lê. Os restantes exigem sessão
   * idle e os que geram resposta mostram a invocação e deixam-na chegar por eventos.
   */
  private async slash(name: string, args: string, modelID: string, agent: AgentName): Promise<void> {
    const parsed = parseSlash(`/${name}${args ? ` ${args}` : ""}`)
    if (!parsed || parsed.kind === "unknown") {
      this.post({ type: "error", message: `Comando desconhecido: /${name}` })
      return
    }
    switch (parsed.kind) {
      case "new":
        return this.newSession()
      case "sessions":
        return this.showSessions()
      case "plan":
        // `/plan` entra no modo plan (agente `plan`): `setPermissionMode`
        // confirma com `modeChanged` e muda o agente.
        this.setPermissionMode("plan")
        return
      case "build":
        // Sair do modo plan volta ao modo `ask`; fora dele, `/build` escolhe
        // o agente `build` (guarda-o por conversa, T52) — sair do Plan já
        // repõe o agente activo guardado.
        if (this.permissionMode === "plan") this.setPermissionMode("ask")
        else {
          this.persistAgent("build")
          this.post({ type: "agentChanged", agent: "build" })
          this.postAgentsList()
        }
        return
      case "model":
        return this.pickModel(parsed.args)
      case "tools":
        // `/tools` (T39): local, como `/model` — lista as ferramentas do
        // modelo activo no chat e nunca é enviado ao servidor como prompt.
        return this.showTools(modelID, agent)
      case "permissions":
        // `/permissions` (T65): local — editor QuickPick das regras do projeto.
        return this.showPermissionsPanel()
      case "agents":
        // `/agents` (T52): local — bloco com todos os agentes configurados.
        return this.showAgentsListBlock(modelID, agent)
      case "skills":
        // `/skills`: local, como `/tools` — lista as skills carregadas no chat.
        return this.showSkills()
      case "effort":
        // `/effort` (T41): local — mostra/escolhe/limpa o esforço do modelo.
        return this.effortSlash(parsed.args, modelID)
      case "fork":
        return this.forkSlash(parsed.args)
      case "rename":
        return this.renameSlash(parsed.args)
      case "copy":
        // `/copy` (T50): local — copia a última resposta em Markdown.
        return this.copyTurn(parsed.args.trim() || undefined)
      case "export":
        // `/export` (T50): local — QuickPick + ficheiro/clipboard.
        return this.exportSlash()
      case "bookmarks":
        // `/bookmarks` (T50): local — lista os marcadores desta sessão.
        return this.showBookmarks()
      case "mcp":
        // `/mcp` (T53): local — painel de servidores MCP.
        return this.showMcpPanel()
      case "hooks":
        // `/hooks` (T62): local — painel de hooks e aprovação do conteúdo.
        return this.showHooksPanel()
      case "plugins":
        // `/plugins` (T72): local — painel de plugins do projeto.
        return this.showPlugins()
      case "memory":
        // `/memory` (T66): local — QuickPick de memória/regras do projeto.
        return this.showMemory()
      case "tasks":
        // T63: local — lista as tarefas em execução desta conversa.
        return this.showTasks()
      case "review-plan":
        // `/review-plan` (T56): local — abre o documento do plano actual.
        return this.reviewPlanSlash()
      case "btw":
        // `/btw <pergunta>` (T59): local — fork + agente plan, cartão acima do compositor.
        return this.btwSlash(parsed.args, modelID)
      case "output-style":
        // `/output-style` (T70): local — escolhe o estilo da sessão.
        return this.outputStyleSlash(parsed.args)
      default:
        return this.serverSlash(parsed.name, parsed.args, parsed.kind, modelID, agent)
    }
  }

  /**
   * `/memory` (T66): abre o QuickPick de memória/regras (`src/memory.ts`).
   * Nada é oferecido depois do picker — nem quando ele é fechado com Esc,
   * nem quando um ficheiro é apenas aberto: cada regra sempre-activa não
   * carregada tem o seu item explícito "Carregar sempre: <ficheiro>" e só
   * escolhê-lo corre `offerAddRuleToInstructions`.
   */
  private async showMemory(): Promise<void> {
    try {
      await showMemoryPicker(this.memoryHost())
    } catch (err) {
      this.reportError(err, "abrir memória falhou")
    }
  }

  private async pickModel(args: string): Promise<void> {
    // Com ligação mas sem catálogo ainda, espera a leitura em curso (a mesma).
    if (this.bridge && !this.catalog) await this.loadProviderCatalog(this.bridge)
    const models = this.modelOptions()
    if (args.trim()) {
      // `/model <text>` (T73): the alias's real model name alone never
      // selects the alias — an exact text hit on the real model is not a
      // choice (keep the error), exactly as today.
      const found = findModelOption(models, args)
      if (!found) {
        this.post({ type: "error", message: `Modelo não encontrado: ${args.trim()}` })
        return
      }
      this.setActiveModel(found.modelID)
      this.post({ type: "modelChanged", modelID: found.modelID })
      return
    }
    // No-argument path (T73): grouped picker. Shown at once with the known
    // data; the refresh runs in the background and never blocks the picker.
    // Cancelling changes nothing.
    this.pickerTestState = { open: false, rows: [] }
    const pick: ModelPickerResult = await showModelPicker({
      models,
      providers: this.catalog?.providers,
      aliases: this.runtime.aliasesByProvider(),
      activeModelID: this.activeModelID ?? models[0]?.modelID,
      refresh: () => this.runtime.refreshAliases(),
      onRows: (rows) => {
        this.pickerTestState.rows = rows
      },
      onOpen: (control) => {
        this.pickerTestState.open = true
        this.pickerTestState.control = control
      },
      onHide: () => {
        this.pickerTestState.open = false
      },
    })
    this.pickerTestState.open = false
    if (pick) {
      this.setActiveModel(pick)
      this.post({ type: "modelChanged", modelID: pick })
    }
  }

  /**
   * `/effort` (T41): local, como `/model`. Sem argumentos abre um QuickPick
   * com `Padrão` e as variantes do modelo do input; com argumento fixa essa
   * variante (`/effort high`) ou volta ao `Padrão` (`/effort default`). A
   * análise é pura (`parseEffortArg` em `core/effort.ts`); aqui só se
   * aplica, guarda por modelo e confirma com `effortChanged`.
   */
  private async effortSlash(args: string, modelID: string): Promise<void> {
    // Com ligação mas sem catálogo ainda, espera a leitura em curso (a mesma).
    if (this.bridge && !this.catalog) await this.loadProviderCatalog(this.bridge)
    const options = this.modelOptions()
    const wanted = typeof modelID === "string" ? modelID.trim() : ""
    const target =
      wanted && options.some((m) => m.modelID === wanted) ? wanted : (this.activeModelID ?? options[0].modelID)
    const variants = this.variantsForModel(target)
    const parsed = parseEffortArg(args, variants)
    if (parsed.kind === "show") {
      if (variants.length === 0) {
        this.post({ type: "error", message: "Este modelo não tem variantes de esforço." })
        return
      }
      const current = this.variantForModel(target)
      const pick = await vscode.window.showQuickPick(
        [
          {
            label: "Padrão",
            description: current === undefined ? "actual" : undefined,
            variant: undefined as string | undefined,
          },
          ...variants.map((v) => ({
            label: v,
            description: v === current ? "actual" : undefined,
            variant: v as string | undefined,
          })),
        ],
        { title: "Esforço", placeHolder: "Escolhe o esforço do modelo" },
      )
      if (pick) this.setEffortVariant(target, pick.variant)
      return
    }
    if (parsed.kind === "invalid") {
      this.post({ type: "error", message: parsed.message })
      return
    }
    this.setEffortVariant(target, parsed.kind === "clear" ? undefined : parsed.variant)
  }

  /**
   * `/tools` (T39): lista, num bloco colapsável no chat, as ferramentas que
   * o servidor dá ao modelo activo (`tool.list` da bridge), anotadas com o
   * efeito do modo/agente actuais. É só leitura e local: não precisa de
   * sessão parada (funciona com o agente ocupado), não mostra bolha de
   * utilizador nem envia nada ao modelo, e os argumentos do comando são
   * ignorados. O modelo é o do input (`modelID` do webview), com o activo
   * da barra de estado como reserva; o agente efectivo é o do input, com o
   * modo `plan` a contar sempre como agente `plan`.
   */
  private async showTools(modelID: string, agent: AgentName): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      if (!bridge) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      const chosen =
        typeof modelID === "string" && modelID.trim() ? modelID : this.activeModelID
      const parsed = this.parseModel(chosen?.trim() || this.modelOptions()[0].modelID)
      // T52: o agente efectivo é o escolhido (qualquer primário), com o modo
      // `plan` a contar sempre como agente `plan` — como no envio.
      const effectiveAgent: AgentName =
        this.permissionMode === "plan" ? "plan" : this.effectiveAgentForSend(agent)
      const list = await bridge.listTools(
        parsed.providerID,
        parsed.modelID,
        effectiveAgent,
        this.permissionMode,
      )
      if (this.bridge !== bridge) return
      this.post({ type: "toolsList", list })
    } catch (err) {
      this.reportError(err, "listar ferramentas falhou")
    }
  }

  /**
   * `/skills`: lista, num bloco colapsável no chat, as skills que o servidor
   * carregou (projeto, globais e incorporadas). Só leitura e local, como o
   * `/tools`: funciona com o agente ocupado e não envia nada ao modelo.
   */
  /**
   * `/agents` (T52): lista, num bloco colapsável no chat, todos os agentes
   * que o servidor tem configurados (`app.agents`), com nome, modo, modelo
   * próprio, descrição e resumo de permissões, mais a acção "Criar
   * agente…". Só leitura e local, como o `/tools`: funciona com o agente
   * ocupado e não envia nada ao modelo. A pílula repõe-se com a mesma
   * lista (`agentsChanged`) para o agente activo ficar em sincronia.
   */
  private async showAgentsListBlock(_modelID: string, _agent: AgentName): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      if (!bridge) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      const list = await this.loadAgentsList()
      if (this.bridge !== bridge) return
      this.post({ type: "agentsList", list })
      this.onAgentsLoaded()
    } catch (err) {
      this.reportError(err, "listar agentes falhou")
    }
  }

  /**
   * "Criar agente…" (T52, acção do bloco `/agents`): pede o nome num
   * InputBox e abre (cria se faltar) `.opencode/agent/<nome>.md` com o
   * modelo de frontmatter (`agentFileTemplate` em `core/agents.ts`), com o
   * modelo activo no `model` quando o tem. Ao guardar um ficheiro de
   * agente do projeto, oferece reiniciar o servidor (o servidor só apanha
   * ficheiros novos no arranque) e recarrega a lista de agentes.
   */
  private async createAgent(): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]
    if (!folder) {
      this.post({ type: "error", message: "Abre uma pasta primeiro para criar um agente." })
      return
    }
    const name = await vscode.window.showInputBox({
      prompt: "Nome do agente",
      placeHolder: "ex.: revisor",
      validateInput: (value) => {
        if (value.trim() === "") return "Escreve um nome para o agente."
        return cleanAgentFileName(value) ? undefined : "O nome não pode ter barras nem quebras de linha."
      },
    })
    const clean = cleanAgentFileName(name ?? "")
    if (!clean) return
    const uri = vscode.Uri.joinPath(folder.uri, ".opencode", "agent", `${clean}.md`)
    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folder.uri, ".opencode", "agent"))
    } catch {
      // a pasta pode já existir
    }
    let exists = true
    try {
      await vscode.workspace.fs.stat(uri)
    } catch {
      exists = false
    }
    if (!exists) {
      const modelID = this.activeModelID ?? this.modelOptions()[0].modelID
      await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(agentFileTemplate(clean, modelID)))
    }
    const doc = await vscode.workspace.openTextDocument(uri)
    await vscode.window.showTextDocument(doc, { preview: false })
    this.output.appendLine(`[chat] ficheiro de agente aberto: ${uri.fsPath}`)
  }

  /**
   * Um documento `.opencode/agent/*.md` foi guardado (T52): o servidor só
   * apanha ficheiros novos no arranque, por isso oferece reiniciar — e
   * recarrega a lista para a pílula quando a ligação já os conhece.
   */
  async onAgentFileSaved(uri: vscode.Uri): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0]
    if (!folder) return
    const rel = uri.fsPath.slice(folder.uri.fsPath.length).replace(/\\/g, "/").toLowerCase()
    if (!rel.includes("/.opencode/agent/") || !rel.endsWith(".md")) {
      return
    }
    this.agentsList = undefined
    this.agentsPromise = undefined
    void this.postAgentsList()
    // Todas as conversas ouvem o evento; só a da sidebar pergunta, uma vez.
    if (this.kind !== "sidebar") return
    const pick = await vscode.window.showInformationMessage(
      "Agente guardado. Reiniciar o servidor para o novo agente aparecer?",
      "Reiniciar servidor",
      "Agora não",
    )
    if (pick === "Reiniciar servidor") {
      await this.runtime.restart()
    }
  }

  private async showSkills(): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      if (!bridge) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      const list = await bridge.listSkills()
      if (this.bridge !== bridge) return
      this.post({ type: "skillsList", list })
    } catch (err) {
      this.reportError(err, "listar skills falhou")
    }
  }

  /**
   * Confirmação modal de `/undo`, de `/redo` e dos checkpoints (T17): o
   * revert/unrevert do OpenCode repõem ficheiros do projeto inteiro a partir
   * de snapshots e podem apagar alterações feitas fora do agente (incidente
   * T06c/T11). O texto é o mesmo nos três sítios; só muda o rótulo do botão.
   */
  private async confirmRevertRedo(action: string, message?: string): Promise<boolean> {
    const confirm = await vscode.window.showWarningMessage(
      message ??
        "Isto repõe ficheiros do projeto para o estado desse ponto. Alterações feitas depois, incluindo as tuas, podem perder-se.",
      { modal: true },
      action,
    )
    return confirm === action
  }

  /**
   * Reverte a sessão a partir de `targetID` (T11/T17): a confirmação modal, o
   * `session.revert`, o reset da vista com o histórico cortado
   * (`sliceBeforeRevert` na bridge) e o ressincronizar são exactamente os do
   * `/undo` — só muda o alvo e o texto do separador. Depois do reset vem o
   * `redoAvailable: true`, para o "Refazer" aparecer já a seguir ao reset.
   */
  private async applyRevert(
    bridge: IOpencodeBridge,
    sid: string,
    targetID: string,
    label: string,
    confirmMessage?: string,
  ): Promise<boolean> {
    if (!(await this.confirmRevertRedo("Desfazer", confirmMessage))) return false
    await bridge.revertSession(sid, targetID)
    if (this.bridge !== bridge || this.sessionID !== sid) return false
    // O revert tira o texto das regras do contexto (T66): elas voltam a ser
    // anexadas quando casarem de novo (o reenvio de um pedido editado passa
    // por aqui também).
    this.ruleTracker.clear(sid)
    this.post({ type: "sessionReset", sessionID: sid, label })
    // O reset apaga as bolhas e o histórico reposto já traz os ids reais:
    // nenhum provisório pendente tem bloco onde possa ser trocado (T17).
    this.pendingUserMessages.clear()
    // E a conversa voltou atrás: as mensagens em fila foram escritas para o
    // ramo que acabou de cair, por isso caem também (T18).
    this.messageQueue.clear()
    this.postQueue()
    this.post({ type: "redoAvailable", available: true })
    this.usage.reset()
    await this.replayHistory(bridge, sid)
    if (this.bridge !== bridge || this.sessionID !== sid) return false
    await this.resync()
    return true
  }

  /** Repõe as mensagens revertidas (T11/T17): o mesmo caminho de `applyRevert` ao contrário, com o "Refazer" a desaparecer. */
  private async applyUnrevert(bridge: IOpencodeBridge, sid: string): Promise<void> {
    if (!(await this.confirmRevertRedo("Refazer"))) return
    await bridge.unrevertSession(sid)
    if (this.bridge !== bridge || this.sessionID !== sid) return
    // Como no revert (T66): o ramo repõe-se com o texto das regras; o
    // registo limpa-se para voltarem a ser anexadas quando casarem.
    this.ruleTracker.clear(sid)
    this.post({ type: "sessionReset", sessionID: sid, label: "Última mensagem refeita" })
    this.pendingUserMessages.clear()
    this.messageQueue.clear()
    this.postQueue()
    this.post({ type: "redoAvailable", available: false })
    this.usage.reset()
    await this.replayHistory(bridge, sid)
    if (this.bridge !== bridge || this.sessionID !== sid) return
    await this.resync()
  }

  /**
   * Botão "Voltar a este ponto" de uma mensagem do utilizador (T17): valida o
   * id contra o histórico da sessão activa. As bolhas enviadas ao vivo já
   * trazem o id real (`userMessageID` troca o provisório quando o servidor
   * anuncia a mensagem), mas um id que aí não esteja — por exemplo o
   * provisório de uma invocação de slash, que nunca é associado — falha
   * aqui com um aviso em vez de ir para o `session.revert`. Com id válido,
   * é o mesmo caminho do `/undo`.
   */
  private async revertToMessage(messageID: string): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      if (this.busy) {
        this.post({ type: "error", message: "O agente está ocupado. Espera que termine ou para-o primeiro." })
        return
      }
      const targetID = typeof messageID === "string" ? messageID.trim() : ""
      const history = targetID ? await bridge.history(sid) : []
      if (this.bridge !== bridge || this.sessionID !== sid) return
      if (!hasUserMessage(history, targetID)) {
        this.post({
          type: "error",
          message: "Esta mensagem não está no histórico desta sessão, por isso não há ponto a que voltar.",
        })
        return
      }
      await this.applyRevert(bridge, sid, targetID, "Voltou a este ponto")
    } catch (err) {
      this.reportError(err, "voltar a este ponto falhou")
    }
  }

  // ---------- Checkpoint variants (T64) ----------

  /**
   * Guarda comum das variantes do menu "Voltar a este ponto" (T64): a mesma
   * do `revertToMessage` — sessão ligada, não ocupado, id validado com
   * `hasUserMessage` contra o histórico da sessão activa. Devolve o alvo
   * validado, ou `undefined` já com o erro em pt-PT publicado no chat.
   */
  private async validateCheckpointTarget(
    bridge: IOpencodeBridge,
    sid: string,
    messageID: string,
  ): Promise<string | undefined> {
    if (this.busy) {
      this.post({ type: "error", message: "O agente está ocupado. Espera que termine ou para-o primeiro." })
      return undefined
    }
    const targetID = typeof messageID === "string" ? messageID.trim() : ""
    const history = targetID ? await bridge.history(sid) : []
    if (this.bridge !== bridge || this.sessionID !== sid) return undefined
    if (!hasUserMessage(history, targetID)) {
      this.post({
        type: "error",
        message: "Esta mensagem não está no histórico desta sessão, por isso não há ponto a que voltar.",
      })
      return undefined
    }
    return targetID
  }

  /**
   * Troca esta conversa para uma sessão já ramificada (T64): o mesmo fim do
   * "Mudar para aqui" do `forkFromMessage` — reclama a sessão no registo,
   * repõe a vista (`sessionReset` + histórico + resync) e mantém o título
   * do ramo. Quem chama já validou que a sessão não está aberta noutra
   * conversa (senão o `setSessionID` recusaria a reclamação).
   */
  private async switchToForkedSession(
    bridge: IOpencodeBridge,
    newID: string,
    finalTitle: string,
  ): Promise<void> {
    const owner = this.runtime.registry.ownerOf(newID)
    if (owner !== undefined && owner !== this.id) {
      this.post({ type: "error", message: "Esta sessão já está aberta noutra conversa (sidebar ou separador)." })
      return
    }
    this.setSessionID(newID)
    this.busy = false
    this.post({ type: "sessionReset", sessionID: newID })
    this.post({ type: "status", state: "ready" })
    this.noteSessionTitle(finalTitle)
    await this.replayHistory(bridge, newID)
    if (this.bridge !== bridge || this.sessionID !== newID) return
    await this.resync()
  }

  /**
   * Variantes do menu "Voltar a este ponto" (T64): "Só a conversa" ramifica
   * na mensagem (o fork exclui-a: voltar ao que vem antes dela) e muda esta
   * conversa para o ramo, sem tocar nos ficheiros nem apagar a original;
   * "Resumir a partir daqui" ramifica, resume o ramo com o modelo actual e
   * só depois muda — se o resumo falhar, apaga o ramo acabado de criar e
   * fica na conversa original. "Só o código" anda por `codeOnlyFromMessage`.
   * "Código e conversa" continua a ser o `revertToMessage` (sem passar por
   * aqui).
   */
  private async checkpointVariant(
    messageID: string,
    variant: "conversationOnly" | "codeOnly" | "summarizeFromHere",
  ): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      // O webview pode mandar qualquer texto: só as três variantes passam.
      const asked: unknown = variant
      if (!isCheckpointVariant(asked) || asked === "codeAndConversation") {
        this.post({ type: "error", message: "Opção de checkpoint desconhecida." })
        return
      }
      const targetID = await this.validateCheckpointTarget(bridge, sid, messageID)
      if (!targetID) return
      if (variant === "codeOnly") {
        await this.codeOnlyFromMessage(bridge, sid, targetID)
        return
      }
      const originalTitle = this.sessionTitle ?? (await this.runtime.findSessionTitle(sid))
      if (this.bridge !== bridge || this.sessionID !== sid) return
      const newID = await bridge.forkSession(sid, targetID)
      if (this.bridge !== bridge) return
      const finalTitle = forkTitle(originalTitle)
      await bridge.renameSession(newID, finalTitle)
      if (variant === "summarizeFromHere") {
        const chosen = this.activeModelID ?? this.modelOptions()[0].modelID
        const parsed = this.parseModel(chosen?.trim() || this.modelOptions()[0].modelID)
        try {
          await bridge.summarizeSession(newID, parsed.providerID, parsed.modelID)
        } catch (err) {
          // O resumo falhou: o ramo não serve sem resumo — apaga-o e fica-se
          // na conversa original, com o erro em pt-PT.
          try {
            await bridge.deleteSession(newID)
          } catch {
            this.output.appendLine(`[chat] apagar ramo sem resumo (${newID}) falhou`)
          }
          this.reportError(err, "resumir a partir daqui falhou")
          return
        }
        if (this.bridge !== bridge || this.sessionID !== sid) return
      }
      // T70: o ramo herda o estilo de saída da sessão de origem.
      this.copyOutputStyleToFork(sid, newID)
      await this.switchToForkedSession(bridge, newID, finalTitle)
    } catch (err) {
      this.reportError(err, "variante de checkpoint falhou")
    }
  }

  /**
   * As alterações por mensagem do servidor (`info.summary.diffs` de
   * `session.messages`), a fonte por turno que o `getDiff` agrega para a
   * lista toda (T64). Sem `rawMessages` na bridge, lista vazia: a variante
   * diz que não há código a desfazer em vez de inventar outra fonte.
   */
  private async messageFileChangesFor(bridge: IOpencodeBridge, sid: string): Promise<MessageFileChanges[]> {
    if (!bridge.rawMessages) return []
    const raw = await bridge.rawMessages(sid)
    return perMessageFileChanges(raw)
  }

  /**
   * "Só o código" (T64): desfaz, ficheiro a ficheiro, todas as alterações
   * feitas da mensagem-alvo em diante, mantendo a conversa. Confirmação
   * modal pt-PT que lista os ficheiros (criado/modificado/apagado);
   * cancelar não escreve nada. Cada ficheiro passa pelas mesmas guardas do
   * "Desfazer" (`prepareUndo`/`performUndo`: editor sujo e patch contra o
   * disco actual): o que não aplicar limpo — edição feita à mão — fica por
   * desfazer e é listado no fim como "não desfeito (alterado à mão)".
   * Ficheiro criado pela sessão só é apagado quando o conteúdo actual ainda
   * é o que o agente escreveu (a guarda do patch no `resolveBefore`).
   */
  private async codeOnlyFromMessage(
    bridge: IOpencodeBridge,
    sid: string,
    targetID: string,
  ): Promise<void> {
    const perMessage = await this.messageFileChangesFor(bridge, sid)
    if (this.bridge !== bridge || this.sessionID !== sid) return
    const collected = collectCodeChangesFromMessage(perMessage, targetID)
    if (!collected) {
      this.post({
        type: "error",
        message: "Esta mensagem não está no histórico desta sessão, por isso não há código a desfazer a partir dela.",
      })
      return
    }
    if (collected.length === 0) {
      this.post({ type: "error", message: "Nenhuma alteração de ficheiros a partir desta mensagem." })
      return
    }
    const confirmed = await showModal(buildCodeOnlyConfirmMessage(collected), "Desfazer código")
    if (confirmed !== "Desfazer código") return
    if (this.bridge !== bridge || this.sessionID !== sid) return
    const undone: string[] = []
    const skipped: string[] = []
    // Ficheiros também alterados ANTES da mensagem: a entrada do working set
    // tem esses patches também — desfazer por ela apagava código anterior ao
    // checkpoint. Nesses só se usa a alteração recolhida (desta mensagem em diante).
    const changedBefore = filesChangedBeforeMessage(perMessage, targetID)
    for (const entry of collected) {
      if (this.sessionID !== sid) break
      // A tentativa é sobre a entrada fresca do working set quando lá está e
      // só tem alterações desta mensagem em diante; senão, a alteração
      // recolhida por mensagem, com as mesmas guardas.
      // `performUndo` relê a entrada do working set (a sessão toda): só a usa
      // quando o ficheiro não mudou antes do checkpoint.
      const partial = changedBefore.has(fileChangeKey(entry.file))
      const current = partial ? entry : (this.changes.get(entry.file) ?? entry)
      const prepared = await this.prepareUndo(current, false)
      if (!("target" in prepared)) {
        skipped.push(current.file)
        continue
      }
      if (!partial && this.changes.isVisible(current.file)) {
        const done = await this.performUndo(current, prepared.target, sid)
        if ("done" in done) undone.push(current.file)
        else skipped.push(current.file)
        continue
      }
      if (!partial && current !== entry) {
        // Entrada do working set guardada/mantida: não se desfaz por fora.
        skipped.push(current.file)
        continue
      }
      const before = await this.resolveBefore(entry)
      if (before === undefined || this.hasDirtyTarget(prepared.target)) {
        skipped.push(entry.file)
        continue
      }
      if (undoActionFor(entry) === "delete-file") {
        await vscode.workspace.fs.delete(prepared.target)
      } else {
        try {
          await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(prepared.target.fsPath)))
        } catch {
          // A pasta já existe: a escrita decide.
        }
        await vscode.workspace.fs.writeFile(prepared.target, new TextEncoder().encode(before))
      }
      this.beforeByKey.delete(fileChangeKey(entry.file))
      this.forgetMetadataFileChange(entry.file)
      this.fireBeforeChange(entry.file)
      this.output.appendLine(`[chat] código desfeito a partir do checkpoint: ${entry.file}`)
      undone.push(entry.file)
    }
    this.output.appendLine(
      `[chat] só o código: ${undone.length} de ${collected.length} ficheiro(s) desfeito(s); por desfazer: ${skipped.join(", ") || "-"}`,
    )
    if (this.sessionID === sid) this.postFileChanges()
    if (skipped.length > 0) {
      this.post({
        type: "error",
        message: `Código desfeito em ${undone.length} de ${collected.length} ficheiro(s). Não desfeito (alterado à mão): ${skipped.join(", ")}.`,
      })
    }
  }

  /**
   * Botão "Editar" de uma mensagem do utilizador (T54): valida o id
   * contra o histórico da sessão activa (a mesma guarda do
   * `revertToMessage`) e devolve o texto original, os chips de contexto
   * da mensagem e as imagens reutilizáveis para o editor inline da
   * bolha. Sem sessão, ocupado ou fora do histórico, é um `error` em
   * pt-PT e nada abre. Os chips vêm da fotografia da bolha no servidor
   * (`session.messages`, file-parts de texto) quando há; no caminho
   * simples (sem mensagens cruas) vão vazios, como no histórico reposto.
   */
  private async editUserMessage(messageID: string): Promise<void> {
    try {
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem sessão activa para editar." })
        return
      }
      if (this.busy) {
        this.post({
          type: "error",
          message: "O agente está ocupado. Espera que termine ou para-o primeiro.",
        })
        return
      }
      const targetID = typeof messageID === "string" ? messageID.trim() : ""
      if (!targetID) {
        this.post({ type: "error", message: "Esta mensagem não está no histórico desta sessão." })
        return
      }
      const history = await bridge.history(sid)
      if (this.bridge !== bridge || this.sessionID !== sid) return
      if (!hasUserMessage(history, targetID)) {
        this.post({
          type: "error",
          message: "Esta mensagem não está no histórico desta sessão, por isso não pode ser editada.",
        })
        return
      }
      const entry = history.find((h) => h.role === "user" && h.id === targetID)
      const text = entry && entry.role === "user" ? entry.text : ""
      const pendingTemp = this.pendingUserMessages.pending().length > 0
      if (!canEditUserMessage({ text, busy: false, hasPendingTempID: pendingTemp })) {
        this.post({
          type: "error",
          message:
            text.startsWith("/")
              ? "As invocações de comandos não podem ser editadas."
              : "Esta mensagem não pode ser editada.",
        })
        return
      }
      // Chips da fotografia da bolha nesta vista e imagens reutilizáveis
      // da mensagem crua do servidor, quando a bridge as expõe (T51
      // fundido): sem `rawMessages`, só o texto e os chips voltam.
      let chips: ContextChip[] = []
      let images: { mime: string; filename?: string; url: string }[] = []
      if (bridge.rawMessages) {
        try {
          const raw = await bridge.rawMessages(sid)
          if (this.bridge !== bridge || this.sessionID !== sid) return
          const rawEntry = raw.find((m) => {
            const rec = m && typeof m === "object" ? (m as { info?: { id?: unknown } }).info : undefined
            return rec?.id === targetID
          })
          images = reusableFileParts(rawEntry).map((p) => ({
            mime: p.mime,
            ...(p.filename ? { filename: p.filename } : {}),
            url: p.url,
          }))
          // As imagens (T51) vão em `images`, não repetidas nos chips.
          chips = (this.userBubbleChips.get(targetID) ?? []).filter((c) => c.kind !== "image").map((c) => ({ ...c }))
        } catch {
          // Sem a forma crua, a edição segue só com o texto.
        }
      }
      this.post({ type: "editUserMessage", messageID: targetID, text, chips, images })
    } catch (err) {
      this.reportError(err, "preparar edição falhou")
    }
  }

  /**
   * "Reenviar" do editor inline (T54): confirma com o texto adaptado do
   * checkpoint ("As alterações a ficheiros feitas a partir deste pedido
   * vão ser desfeitas"), reverte a sessão a partir da mensagem original
   * e envia o texto editado com o modelo/agente/esforço actuais da
   * conversa, pelo caminho de envio normal (`send`-equivalente aqui:
   * entra em fila se estiver ocupado, senão vai direito — `busy` é
   * recusado à entrada, por isso o reenvio vai directo pela fila vazia).
   * Se o revert falhar, nada é enviado. `images` reutilizadas da
   * mensagem original (quando T51 está fundido) vão à frente do texto,
   * na mesma posição relativa do envio original.
   */
  private async resendEditedMessage(
    messageID: string,
    editedRaw: string,
    modelID: string,
    agent: AgentName,
  ): Promise<void> {
    try {
      const text = editedTextToSend(editedRaw)
      if (text === undefined) {
        this.post({ type: "error", message: "Escreve um texto antes de reenviar." })
        return
      }
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      if (this.busy) {
        this.post({ type: "error", message: "O agente está ocupado. Espera que termine ou para-o primeiro." })
        return
      }
      const targetID = typeof messageID === "string" ? messageID.trim() : ""
      const history = targetID ? await bridge.history(sid) : []
      if (this.bridge !== bridge || this.sessionID !== sid) return
      const entry = history.find((h) => h.role === "user" && h.id === targetID)
      if (!entry || entry.role !== "user") {
        this.post({
          type: "error",
          message: "Esta mensagem não está no histórico desta sessão, por isso não pode ser reenviada.",
        })
        return
      }
      if (!canEditUserMessage({ text: entry.text, busy: false, hasPendingTempID: false })) {
        this.post({ type: "error", message: "Esta mensagem não pode ser editada nem reenviada." })
        return
      }
      // Imagens reutilizadas da mensagem original (T51 fundido): as
      // file-parts do servidor, já filtradas por `buildEditResendParts`.
      let rawEntry: unknown
      if (bridge.rawMessages) {
        try {
          const raw = await bridge.rawMessages(sid)
          if (this.bridge !== bridge || this.sessionID !== sid) return
          rawEntry = raw.find((m) => {
            const rec = m && typeof m === "object" ? (m as { info?: { id?: unknown } }).info : undefined
            return rec?.id === targetID
          })
        } catch {
          rawEntry = undefined
        }
      }
      const parts: PromptPart[] = buildEditResendParts(text, rawEntry).map((p) =>
        p.type === "text"
          ? { type: "text", text: p.text }
          : { type: "file", mime: p.mime, filename: p.filename ?? "", url: p.url },
      )
      const confirmMessage =
        "As alterações a ficheiros feitas a partir deste pedido vão ser desfeitas. Isto repõe ficheiros do projeto para o estado desse ponto. Alterações feitas depois, incluindo as tuas, podem perder-se."
      // T62: o hook corre ANTES de confirmar/reverter — com bloqueio nada é
      // revertido/abortado e o texto editado volta ao compositor. Depois da
      // confirmação do utilizador, só então o revert acontece. Só o Parar
      // cancela a reedição (contador `hookStops`, round 3); uma actividade
      // qualquer entretanto não.
      this.hookActivity++
      const stopsBeforeEdit = this.hookStops
      const hookContext = await this.runSubmitHooks(text)
      if (hookContext === "blocked") {
        this.post({ type: "queuedEdit", text, chips: [] })
        return
      }
      if (
        this.bridge !== bridge ||
        this.sessionID !== sid ||
        !maySubmissionGoOut({
          submittedSessionID: sid,
          currentSessionID: this.sessionID,
          stoppedSinceSubmission: this.hookStops !== stopsBeforeEdit,
        })
      ) {
        this.post({ type: "queuedEdit", text, chips: [] })
        return
      }
      // `applyRevert` confirma (texto adaptado) e, se o utilizador
      // cancelar, nada acontece. Se o revert falhar, lança e o catch
      // aqui reporta sem enviar nada.
      if (!(await this.applyRevert(bridge, sid, targetID, "Pedido editado e reenviado", confirmMessage))) return
      if (this.bridge !== bridge || this.sessionID !== sid) return
      if (hookContext) {
        // Contexto entre os chips/imagens reutilizados e o texto editado.
        parts.splice(parts.length - 1, 0, { type: "text", text: hookContext, synthetic: true })
      }
      // Reenvio pelo caminho normal: modelo/agente actuais da conversa,
      // esforço do modelo do envio, fila limpa pelo revert.
      const resolvedModelID = typeof modelID === "string" && modelID.trim() !== "" ? modelID : this.modelOptions()[0].modelID
      const resolvedAgent = this.effectiveAgentForSend(agent)
      const sendVariant = this.variantForModel(resolvedModelID)
      const entry2: QueuedSend = {
        id: randomUUID(),
        sessionID: sid,
        text,
        modelID: resolvedModelID,
        agent: resolvedAgent,
        ...(sendVariant ? { variant: sendVariant } : {}),
        chips: imagesOfParts(parts).map((image) => ({
          id: randomUUID(),
          label: image.filename,
          kind: "image" as const,
          thumb: image.url,
        })),
        parts,
      }
      if (this.messageQueue.paused) this.messageQueue.resume()
      if (shouldQueueMessage(this.busy, this.messageQueue.size)) {
        if (this.messageQueue.enqueue(entry2)) {
          this.consumeSessionHookContext(sid)
          this.postQueue()
          void this.drainQueue()
        }
        return
      }
      await this.deliverPrompt(bridge, sid, entry2)
      this.consumeSessionHookContext(sid)
      this.post({ type: "redoAvailable", available: false })
    } catch (err) {
      this.reportError(err, "reenviar pedido editado falhou")
    }
  }

  /** Botão "Refazer" da barra de checkpoint (T17): o mesmo caminho do `/redo`. */
  private async redoRevert(): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      if (this.busy) {
        this.post({ type: "error", message: "O agente está ocupado. Espera que termine ou para-o primeiro." })
        return
      }
      await this.applyUnrevert(bridge, sid)
    } catch (err) {
      this.reportError(err, "refazer falhou")
    }
  }

  private async serverSlash(
    name: string,
    args: string,
    kind: "compact" | "undo" | "redo" | "init" | "command",
    modelID: string,
    agent: AgentName,
  ): Promise<void> {
    try {
      await this.ensureConnected()
      const bridge = this.bridge
      const sid = this.sessionID
      if (!bridge || !sid) {
        this.post({ type: "error", message: "Sem ligação ao servidor OpenCode." })
        return
      }
      if (this.busy) {
        this.post({ type: "error", message: "O agente está ocupado. Espera que termine ou para-o primeiro." })
        return
      }
      const invocation = `/${name}${args ? ` ${args}` : ""}`
      const parsed = this.parseModel(modelID || this.modelOptions()[0].modelID)
      // Como em `send`: a resposta deste comando (compactar incluído) roda
      // com este modelo, para o limite do cabeçalho (T15) ser o dele.
      this.usageModelID = `${parsed.providerID}/${parsed.modelID}`

      if (kind === "undo") {
        const targetID = lastUserMessageID(await bridge.history(sid))
        if (this.bridge !== bridge || this.sessionID !== sid) return
        if (!targetID) {
          this.post({ type: "error", message: "Não há mensagem para desfazer." })
          return
        }
        await this.applyRevert(bridge, sid, targetID, "Última mensagem desfeita")
        return
      }
      if (kind === "redo") {
        await this.applyUnrevert(bridge, sid)
        return
      }

      if (kind === "command") {
        const project = await bridge.listCommands()
        if (this.bridge !== bridge || this.sessionID !== sid) return
        const found = project.find((c) => c.name.toLowerCase() === name.toLowerCase())
        if (!found) {
          this.post({ type: "error", message: `Comando desconhecido: /${name}` })
          return
        }
        this.noteFirstUserMessage()
        this.post({ type: "userMessage", id: randomUUID(), text: invocation, chips: [] })
        this.busy = true
        this.post({ type: "status", state: "busy" })
        // Um comando do projeto também cria um prompt (T41): leva o esforço
        // guardado do modelo e carimba-o nos `step-finish` desta volta.
        const commandVariant = this.variantForModel(`${parsed.providerID}/${parsed.modelID}`)
        this.liveTurnVariant = commandVariant
        await bridge.runCommand(sid, {
          command: found.name,
          arguments: args,
          agent: this.effectiveAgentForSend(agent),
          model: `${parsed.providerID}/${parsed.modelID}`,
          ...(commandVariant ? { variant: commandVariant } : {}),
        })
        if (this.bridge === bridge && this.sessionID === sid) await this.resync()
        return
      }

      // compact / init: mostram a invocação; a resposta chega por eventos.
      // Nenhum dos dois envia variante (T41): a volta não carimba esforço.
      this.liveTurnVariant = undefined
      this.noteFirstUserMessage()
      this.post({ type: "userMessage", id: randomUUID(), text: invocation, chips: [] })
      this.busy = true
      this.post({ type: "status", state: "busy" })
      if (kind === "compact") {
        await bridge.summarizeSession(sid, parsed.providerID, parsed.modelID)
        // A compactação resume a conversa e o texto das regras sai do
        // contexto (T66): limpa o registo para voltarem a ser anexadas.
        this.ruleTracker.clear(sid)
      } else {
        // O servidor exige messageID "msg_"+26 no session.init (um UUID puro
        // é rejeitado); ver toServerMessageID em src/core/slash.ts.
        await bridge.initSession(sid, parsed.providerID, parsed.modelID, toServerMessageID(randomUUID()))
      }
      if (this.bridge === bridge && this.sessionID === sid) await this.resync()
    } catch (err) {
      this.busy = false
      this.output.appendLine(`[chat] comando /${name} falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: errorMessage(err) })
      this.post({ type: "status", state: "error", message: errorMessage(err) })
    }
  }

  // ---------- Alterações da sessão (T20) ----------

  /**
   * URI do documento virtual com o conteúdo de antes de um ficheiro. O
   * caminho é o do ficheiro real: o multi-diff (T69) mostra-o no título de
   * um ficheiro apagado e, com outro caminho, marcava os restantes como
   * mudados de nome. Quem lê o conteúdo usa só a query.
   */
  private beforeUriFor(file: string): vscode.Uri {
    const uri = vscode.Uri.parse(`opencode-before:///antes?file=${encodeURIComponent(file)}`)
    const target = this.resolveChangeUri(file, false)
    return target ? uri.with({ path: target.path }) : uri
  }

  /** URI do documento virtual com o patch cru de um ficheiro (só leitura). */
  private patchUriFor(file: string): vscode.Uri {
    return vscode.Uri.parse(`opencode-patch:///patch?file=${encodeURIComponent(file)}`)
  }

  /**
   * URI do documento virtual com o conteúdo proposto por um "Aplicar
   * ao ficheiro" (T24): o irmão do `opencode-before:` do T20 — mesmo
   * provider, mesmo emissor de alterações — para o lado direito do
   * diff que se mostra antes de gravar. `file` é o caminho absoluto;
   * o conteúdo vem de `proposedByKey`.
   */
  private applyUriFor(file: string): vscode.Uri {
    return vscode.Uri.parse(`opencode-apply:///proposto?file=${encodeURIComponent(file)}`)
  }

  /**
   * Conteúdo dos documentos virtuais abertos: em `opencode-before:` o
   * "antes" reconstruído (cache de `resolveBefore`, populada antes de abrir
   * o diff) e em `opencode-patch:` o patch cru do servidor, para quando o
   * ficheiro já mudou e não há "antes" fiável.
   */
  /** Alteração (working set ou metadata) de um ficheiro, para os documentos virtuais. */
  documentChangeFor(file: string): FileChange | undefined {
    return this.editorChangeFor(file)
  }

  /** Conteúdo proposto do "Aplicar" guardado por esta conversa, se houver. */
  proposedContentFor(file: string): string | undefined {
    return this.proposedByKey.get(fileChangeKey(file))
  }

  /** Reconstrói o "antes" de uma alteração desta conversa contra o disco. */
  async resolveBeforeFor(change: FileChange): Promise<string | undefined> {
    return this.resolveBefore(change)
  }

  /** A alteração de um ficheiro já tem o "antes" calculado em cache? */
  cachedBeforeFor(change: FileChange): { hit: boolean; before?: string } {
    const key = fileChangeKey(change.file)
    if (!this.beforeByKey.has(key)) return { hit: false }
    return { hit: true, before: this.beforeByKey.get(key) }
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const file = new URLSearchParams(uri.query).get("file") ?? ""
    if (uri.scheme === "opencode-before") {
      const key = fileChangeKey(file)
      // Sem entrada no working set (T38, revisão): o "antes" pode vir do
      // patch do metadata — é o mesmo `resolveBefore` contra o disco.
      const change = this.changes.get(file) ?? this.metadataChangeFor(file)
      if (!change) return ""
      if (this.beforeByKey.has(key)) {
        // Em conflito não há antes fiável: um documento já aberto passa a
        // mostrar o patch cru em vez de ficar vazio.
        return this.beforeByKey.get(key) ?? change.patches.join("\n")
      }
      if (change.patches.length === 0) return change.before
      const before = await this.resolveBefore(change)
      return before ?? change.patches.join("\n")
    }
    if (uri.scheme === "opencode-apply") {
      // Conteúdo proposto pelo "Aplicar ao ficheiro" (T24) guardado em
      // `proposedByKey`; sem proposta conhecida, o lado direito do diff
      // fica vazio em vez de rebentar com um URI antigo.
      return this.proposedByKey.get(fileChangeKey(file)) ?? ""
    }
    if (uri.scheme === "opencode-patch") {
      return this.changes.get(file)?.patches.join("\n") ?? this.metadataChangeFor(file)?.patches.join("\n") ?? ""
    }
    return ""
  }

  /** Avisa que o conteúdo de antes (ou o patch) de um ficheiro mudou. */
  private fireBeforeChange(file: string): void {
    this.beforeEmitter.fire(this.beforeUriFor(file))
    this.beforeEmitter.fire(this.patchUriFor(file))
  }

  /**
   * Reconstrói o conteúdo de antes de uma alteração contra o ficheiro actual
   * (`restoreBefore` em `core/diff.ts`) e guarda o resultado na cache: texto
   * quando todos os patches batem, `undefined` quando o ficheiro mudou depois
   * do agente. É esta cache que desactiva o "Desfazer" na lista e alimenta o
   * documento `opencode-before:`. Na forma com `before`/`after` devolve o
   * `before` do servidor sem ler o disco.
   */
  private async resolveBefore(change: FileChange): Promise<string | undefined> {
    const key = fileChangeKey(change.file)
    if (change.patches.length === 0) {
      this.beforeByKey.set(key, change.before)
      return change.before
    }
    const target = this.resolveChangeUri(change.file, false)
    if (!target) {
      this.beforeByKey.set(key, undefined)
      return undefined
    }
    let current: string | undefined
    try {
      current = new TextDecoder().decode(await vscode.workspace.fs.readFile(target))
    } catch {
      current = undefined
    }
    const before = restoreBefore(change, current)
    this.beforeByKey.set(key, before)
    return before
  }

  /**
   * Recalcula os "antes" de todas as alterações visíveis contra o disco,
   * refresca os documentos virtuais abertos e republica a lista (com os
   * "Desfazer" desactivados onde o patch já não bate). Para se a sessão
   * activa mudar a meio: nada do que for da sessão antiga se publica.
   */
  private async refreshResolvedBefores(sessionID: string): Promise<void> {
    for (const change of this.changes.visible()) {
      if (this.sessionID !== sessionID) return
      await this.resolveBefore(change)
      this.fireBeforeChange(change.file)
    }
    if (this.sessionID !== sessionID) return
    this.postFileChanges()
  }

  /**
   * Resolve o caminho de uma alteração do servidor para um URI do workspace,
   * com a mesma guarda do `openFile`: só dentro de uma pasta do workspace.
   * O servidor pode devolver caminho absoluto ou relativo ao projecto (a
   * primeira pasta, que é a directoria do servidor); qualquer outro caso
   * fica de fora com um aviso no chat. Devolve `undefined` sem seguir.
   */
  /** Resolve o URI de uma alteração (guarda do workspace, runtime T42). */
  resolveChangeUri(file: string, announce = true): vscode.Uri | undefined {
    // T67: base/validação desta conversa (worktree ou workspace).
    const folders = this.validationFolders()
    const folder = this.baseFolder()
    if (folders.length === 0 || !folder) return undefined
    const p = parseFileRef(file).path
    if (p === "") return undefined
    const target = path.isAbsolute(p) ? vscode.Uri.file(p) : vscode.Uri.joinPath(folder.uri, p)
    const inside = isInsideFolders(target.fsPath, folders, process.platform, realPathResolver)
    if (!inside) {
      // Em verificações em segundo plano (refresh da lista) não se publica o
      // erro outra vez por cada ficheiro: quem pediu a acção anuncia-o.
      if (announce) this.post({ type: "error", message: "Caminho fora do projeto." })
      return undefined
    }
    return target
  }

  /**
   * "Ver diff" (T20): `vscode.diff` entre o `before:` virtual (o antes
   * reconstruído aplicando o patch ao contrário ao ficheiro actual) e o
   * ficheiro. Se o patch já não bater — o ficheiro mudou depois do agente —
   * não há antes fiável para pôr ao lado: mostra-se o patch cru num
   * documento virtual só de leitura com linguagem `diff`, e o "Desfazer"
   * desse ficheiro fica desactivado na lista.
   */
  /** Abre o diff de um ficheiro (runtime/editor T42 delegam aqui). */
  async viewFileDiff(file: string): Promise<void> {
    // T37: o caminho pode vir absoluto do metadata do diff inline (ou do
    // working set da barra); `find` casa as duas formas. Sem entrada no
    // working set (T38, revisão: workspace sem git), o patch do metadata
    // serve — o "antes" reconstrói-se da mesma maneira (`resolveBefore`).
    const change = this.editorChangeFor(file)
    if (!change) {
      this.post({ type: "error", message: "Alteração não encontrada nesta sessão." })
      return
    }
    const target = this.resolveChangeUri(change.file)
    if (!target) return
    const before = await this.resolveBefore(change)
    if (before === undefined) {
      this.postFileChanges()
      this.output.appendLine(
        `[chat] ver diff ${change.file}: o ficheiro mudou depois do agente; a mostrar o patch cru`,
      )
      const doc = await vscode.workspace.openTextDocument(this.patchUriFor(change.file))
      await vscode.languages.setTextDocumentLanguage(doc, "diff")
      await vscode.window.showTextDocument(doc, { preview: true })
      this.post({
        type: "error",
        message: "O ficheiro mudou depois do agente: a mostrar o patch em vez do diff e o Desfazer fica desactivado.",
      })
      return
    }
    this.fireBeforeChange(change.file)
    try {
      await vscode.workspace.fs.stat(target)
    } catch {
      // Apagado pela sessão: o lado direito do diff é o ficheiro que já não
      // existe e o VS Code mostra-o vazio. Nos outros casos é mesmo um erro.
      if (change.status !== "deleted") {
        this.post({ type: "error", message: `Ficheiro não encontrado: ${change.file}` })
        return
      }
    }
    const label = `${path.basename(target.fsPath)} (antes)`
    // T69: a diff aberta por esta conversa é comentável deste lado.
    this.runtime.diffComments.noteOpenedDiff(this.id, this.sessionID, target, change.file)
    await vscode.commands.executeCommand("vscode.diff", this.beforeUriFor(change.file), target, label)
  }

  /**
   * "Ver todas" (T69): opens the VS Code multi-diff (`vscode.changes`)
   * with every visible change of this session, original against the file
   * on disk. Every path goes through `resolveChangeUri` (worktree
   * conversations have another root) and every "before" is rebuilt with
   * `resolveBefore` first; a file whose "before" cannot be rebuilt
   * (changed after the agent) is left out and counted in a pt-PT notice
   * afterwards. If none is left, no empty editor opens. If the session
   * changes while the list is being prepared, it stops.
   */
  async viewAllChanges(): Promise<void> {
    const sid = this.sessionID
    if (!sid) return
    const visible = this.changes.visible()
    if (visible.length === 0) return
    const resolved: { change: FileChange; before: string | undefined; resolvable: boolean; target: vscode.Uri | undefined }[] = []
    for (const change of visible) {
      if (this.sessionID !== sid) return
      const target = this.resolveChangeUri(change.file, false)
      const before = target ? await this.resolveBefore(change) : undefined
      if (this.sessionID !== sid) return
      resolved.push({ change, before, resolvable: target !== undefined, target })
    }
    if (this.sessionID !== sid) return
    const plan = planChangesView(resolved)
    if (plan.entries.length === 0) {
      if (plan.skipped.length > 0) {
        this.postFileChanges()
        void vscode.window.showInformationMessage(
          `Nenhum ficheiro pôde ser aberto no multi-diff: ${plan.skipped.length} ${plan.skipped.length === 1 ? "ficheiro mudou depois do agente" : "ficheiros mudaram depois do agente"}. Usa "Ver diff" num ficheiro para ver o patch.`,
        )
      }
      return
    }
    const byKey = new Map(resolved.map((r) => [fileChangeKey(r.change.file), r]))
    const list: [vscode.Uri, vscode.Uri | undefined, vscode.Uri | undefined][] = []
    for (const entry of plan.entries) {
      const item = byKey.get(fileChangeKey(entry.file))
      const target = item?.target
      if (!target) continue
      // T69: fire the before-change for every file BEFORE opening, exactly
      // as `viewFileDiff` does — an already-open "before" document must
      // refresh its content, not show the old snapshot.
      if (!entry.isNew) this.fireBeforeChange(entry.file)
      const original = entry.isNew ? undefined : this.beforeUriFor(entry.file)
      const modified = entry.isDeleted ? undefined : target
      list.push([target, original, modified])
      // T69: commenting is offered on the modified side of these diffs.
      if (modified) this.runtime.diffComments.noteOpenedDiff(this.id, sid, modified, entry.file)
    }
    if (list.length === 0) return
    try {
      await vscode.commands.executeCommand("vscode.changes", "Alterações da sessão", list)
    } catch (err) {
      this.output.appendLine(`[chat] ver todas falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: "Não foi possível abrir as alterações todas." })
      return
    }
    if (plan.skipped.length > 0) {
      // Notice, not an error: the multi-diff opened fine for the rest.
      const n = plan.skipped.length
      void vscode.window.showInformationMessage(
        `${n} ${n === 1 ? "ficheiro ficou de fora" : "ficheiros ficaram de fora"} do multi-diff porque ${n === 1 ? "mudou" : "mudaram"} depois do agente. Usa "Ver diff" ${n === 1 ? "nesse ficheiro" : "nesses ficheiros"} para ver o patch.`,
      )
    }
  }

  /** "Manter" (T20): tira o ficheiro da lista sem tocar no disco. O caminho pode vir absoluto do diff inline (T37): canoniza-se antes. Sem entrada no working set (T38, revisão), tira o ficheiro do metadata — as decorações/CodeLens do editor desaparecem da mesma maneira. */
  /** "Manter" um ficheiro (runtime/editor T42 delegam aqui). */
  keepFileChange(file: string): void {
    file = this.changes.find(file)?.file ?? this.metadataChangeFor(file)?.file ?? file
    this.changes.keep(file)
    // T69: um ficheiro que sai da lista perde os seus comentários.
    this.runtime.diffComments.dropFile(this.id, file)
    this.forgetMetadataFileChange(file)
    // Republicar mesmo sem mudança (T37): é o sinal para o webview limpar
    // a espera de um "Manter" do diff inline que não tirou nada da lista.
    this.postFileChanges()
  }

  /** Há alterações não guardadas no editor para este ficheiro? (guarda partilhada do "Desfazer"/"Aplicar", T33). */
  private hasDirtyTarget(target: vscode.Uri): boolean {
    return hasDirtyDocument(vscode.workspace.textDocuments, target.fsPath, process.platform)
  }

  /**
   * "Desfazer" (T20): repõe o conteúdo de antes só neste ficheiro — o antes
   * reconstruído pelo `reverseApply` do patch do servidor contra o ficheiro
   * actual (ou o `before` na forma legada) — com `vscode.workspace.fs` e
   * confirmação modal, nunca `session.revert`, que repõe o projecto inteiro
   * a partir de snapshots. Um ficheiro criado pela sessão é apagado em vez
   * de ficar vazio (ver `undoActionFor`). Se o patch já não bater no
   * ficheiro actual, não se escreve nada: o ficheiro mudou depois do agente
   * e escrever o "antes" perderia essas mudanças. A verificação repete-se
   * depois da confirmação, com o modal aberto entretanto. Um documento sujo
   * (alterações não guardadas) do ficheiro alvo também trava a acção — antes
   * do modal e outra vez depois dele, como no "Aplicar ao ficheiro" (T33):
   * escrever no disco com o buffer por guardar faria um guardar posterior
   * repor o conteúdo errado. Com o agente ocupado recusa à partida, pelas
   * mesmas razões.
   *
   * O caminho pode vir absoluto do metadata do diff inline (T37):
   * canoniza-se primeiro para a entrada do working set (`changes.find`),
   * com casamento tolerante absoluto/relativo. A preparação e a escrita
   * vivem em `prepareUndo`/`performUndo`, partilhadas com o "Desfazer
   * tudo" da barra do working set (T37), que confirma uma vez e depois
   * aplica as mesmas guardas ficheiro a ficheiro.
   */
  /** "Desfazer" um ficheiro (runtime/editor T42 delegam aqui). */
  async undoFileChange(file: string): Promise<void> {
    // T37: o caminho pode vir absoluto do metadata do diff inline;
    // canoniza para a entrada do working set antes de qualquer guarda.
    file = this.changes.find(file)?.file ?? file
    const change = this.changes.get(file)
    if (!change || !this.changes.isVisible(file)) {
      // Sem entrada visível no working set (T38, revisão: workspace sem
      // git), o "Desfazer" pode vir do patch do metadata — com as mesmas
      // guardas. Um ficheiro mantido no working set não volta por esta via.
      if (!this.changes.find(file) && !this.changes.get(file)) {
        const metadataChange = this.metadataChangeFor(file)
        if (metadataChange) {
          await this.undoMetadataFileChange(metadataChange)
          return
        }
      }
      this.post({ type: "error", message: "Alteração não encontrada nesta sessão." })
      return
    }
    if (this.busy) {
      this.post({ type: "error", message: "O agente está ocupado. Espera que termine ou para-o primeiro." })
      return
    }
    const prepared = await this.prepareUndo(change, true)
    if (!("target" in prepared)) {
      this.postFileChanges()
      if (prepared.refused) this.post({ type: "error", message: prepared.refused })
      return
    }
    const action = undoActionFor(change)
    const sid = this.sessionID
    const confirmed = await vscode.window.showWarningMessage(
      action === "delete-file"
        ? `Apagar o ficheiro "${change.file}" criado nesta sessão?`
        : `Repor o conteúdo anterior de "${change.file}"? O conteúdo atual pode perder-se.`,
      { modal: true },
      action === "delete-file" ? "Apagar" : "Desfazer",
    )
    if (!confirmed) {
      // Republicar (T37): limpa no webview a espera do botão do diff inline.
      this.postFileChanges()
      return
    }
    const done = await this.performUndo(change, prepared.target, sid)
    if ("done" in done) {
      this.postFileChanges()
      return
    }
    this.postFileChanges()
    if (done.refused) this.post({ type: "error", message: done.refused })
  }

  /**
   * "Desfazer" do ficheiro inteiro quando ele só existe no metadata
   * (T38, revisão — workspace sem git, sem entrada no working set): o
   * "antes" reconstrói-se aplicando os patches do metadata ao contrário
   * ao ficheiro actual (`resolveBefore`/`reverseApply`, que só devolve
   * texto quando o patch bate exactamente), com as mesmas guardas do
   * T20/T33/T37 — agente ocupado recusa, editor sujo recusa antes e
   * depois do modal, escrita só com `workspace.fs`, nunca
   * `session.revert`. Sem correspondência exacta, nada se escreve. Se a
   * fotografia do `session.diff` chegar com o modal aberto, este caminho
   * desiste sem escrever: a entrada passa a ser do working set e é por lá
   * que o utilizador desfaz.
   */
  private async undoMetadataFileChange(initial: FileChange): Promise<void> {
    const refuse = (message: string): void => {
      this.post({ type: "error", message })
      this.postFileChanges()
    }
    if (this.busy) {
      refuse("O agente está ocupado. Espera que termine ou para-o primeiro.")
      return
    }
    const target = this.resolveChangeUri(initial.file)
    if (!target) return
    if (this.hasDirtyTarget(target)) {
      refuse(`Há alterações não guardadas em "${initial.file}": guarda o ficheiro primeiro.`)
      return
    }
    if ((await this.resolveBefore(initial)) === undefined) {
      refuse(`Não dá para desfazer "${initial.file}": o ficheiro mudou depois do agente.`)
      return
    }
    const sid = this.sessionID
    const action = undoActionFor(initial)
    const confirmed = await vscode.window.showWarningMessage(
      action === "delete-file"
        ? `Apagar o ficheiro "${initial.file}" criado nesta sessão?`
        : `Repor o conteúdo anterior de "${initial.file}"? O conteúdo atual pode perder-se.`,
      { modal: true },
      action === "delete-file" ? "Apagar" : "Desfazer",
    )
    if (!confirmed) {
      this.postFileChanges()
      return
    }
    if (this.sessionID !== sid) return
    if (this.changes.find(initial.file) ?? this.changes.get(initial.file)) {
      this.postFileChanges()
      return
    }
    const fresh = this.metadataChangeFor(initial.file)
    if (!fresh) return
    if (this.hasDirtyTarget(target)) {
      refuse(`Há alterações não guardadas em "${fresh.file}": guarda o ficheiro primeiro.`)
      return
    }
    const before = await this.resolveBefore(fresh)
    if (before === undefined) {
      refuse(`Não dá para desfazer "${fresh.file}": o ficheiro mudou depois do agente.`)
      return
    }
    if (undoActionFor(fresh) === "delete-file") {
      await vscode.workspace.fs.delete(target)
    } else {
      try {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target.fsPath)))
      } catch {
        // A pasta já existe (erro comum): a escrita a seguir é quem decide.
      }
      await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(before))
    }
    this.beforeByKey.delete(fileChangeKey(fresh.file))
    this.forgetMetadataFileChange(fresh.file)
    // T69: the file leaves the list when its metadata change is undone.
    this.runtime.diffComments.dropFile(this.id, fresh.file)
    this.fireBeforeChange(fresh.file)
    this.output.appendLine(`[chat] alteração do metadata desfeita: ${fresh.file}`)
    this.postFileChanges()
  }

  /**
   * Primeira metade do "Desfazer" (T20/T37): resolve o alvo, recusa com o
   * editor sujo (antes do modal, T33) e só devolve o alvo quando o
   * conteúdo de antes se consegue reconstruir contra o disco. Com
   * `announcePathError`, um caminho fora do projeto já vai anunciado ao
   * chat (`resolveChangeUri`) e a recusa vem sem mensagem; sem ele, a
   * recusa traz a frase para quem chama a juntar às outras (o "Desfazer
   * tudo"resume tudo numa mensagem só).
   */
  private async prepareUndo(
    change: FileChange,
    announcePathError: boolean,
  ): Promise<{ target: vscode.Uri } | { refused?: string; refreshList?: boolean }> {
    const target = this.resolveChangeUri(change.file, announcePathError)
    if (!target) {
      return announcePathError
        ? { refreshList: false }
        : { refused: `Não dá para desfazer "${change.file}": caminho fora do projeto.` }
    }
    if (this.hasDirtyTarget(target)) {
      return { refused: `Há alterações não guardadas em "${change.file}": guarda o ficheiro primeiro.` }
    }
    const before = await this.resolveBefore(change)
    if (before === undefined) {
      return {
        refused: `Não dá para desfazer "${change.file}": o ficheiro mudou depois do agente.`,
        refreshList: true,
      }
    }
    return { target }
  }

  /**
   * Segunda metade do "Desfazer" (T20/T37), depois da confirmação:
   * repete as guardas todas (sessão, visibilidade, editor sujo outra vez,
   * patch contra o disco outra vez) e só então escreve com
   * `vscode.workspace.fs`. Não publica mensagens: devolve o desfecho para
   * quem chama anunciar (o "Desfazer" de um ficheiro publica já; o
   * "Desfazer tudo" junta as recusas). `listed` diz se a entrada saiu da
   * lista visível (para o chamador republicar `fileChanges`).
   */
  private async performUndo(
    change: FileChange,
    target: vscode.Uri,
    sid: string | undefined,
  ): Promise<{ done: true; listed: boolean } | { refused?: string; refreshList?: boolean; aborted?: boolean }> {
    // A sessão pode ter mudado (ou o ficheiro pode ter mudado) com o modal
    // aberto: nesse caso nada se escreve.
    if (this.sessionID !== sid || !this.changes.isVisible(change.file)) return { aborted: true }
    const fresh = this.changes.get(change.file)
    if (!fresh) return { aborted: true }
    // Depois do modal (T33): o documento pode ter ficado sujo com a
    // confirmação aberta — nesse caso também nada se escreve.
    if (this.hasDirtyTarget(target)) {
      return { refused: `Há alterações não guardadas em "${fresh.file}": guarda o ficheiro primeiro.` }
    }
    const freshBefore = await this.resolveBefore(fresh)
    if (freshBefore === undefined) {
      return {
        refused: `Não dá para desfazer "${fresh.file}": o ficheiro mudou depois do agente.`,
        refreshList: true,
      }
    }
    if (undoActionFor(fresh) === "delete-file") {
      await vscode.workspace.fs.delete(target)
    } else {
      // Um ficheiro apagado pela sessão volta a existir: a pasta pode ter
      // desaparecido entretanto, por isso cria-se o caminho antes de escrever.
      try {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target.fsPath)))
      } catch {
        // A pasta já existe (erro comum): a escrita a seguir é quem decide.
      }
      await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(freshBefore))
    }
    this.beforeByKey.delete(fileChangeKey(fresh.file))
    const listed = this.changes.forget(fresh.file) !== undefined
    // T69: um ficheiro desfeito sai da lista e perde os seus comentários.
    this.runtime.diffComments.dropFile(this.id, fresh.file)
    // O mesmo ficheiro pode existir só no metadata (T38, revisão): desfeita
    // a alteração, as decorações dele não voltam por essa via.
    this.forgetMetadataFileChange(fresh.file)
    this.fireBeforeChange(fresh.file)
    this.output.appendLine(`[chat] alteração desfeita: ${fresh.file}`)
    return { done: true, listed }
  }

  /**
   * "Manter" de um bloco no editor (T38): resolve só esse bloco — as
   * suas decorações e CodeLens desaparecem e os outros blocos do
   * ficheiro ficam. Quando era o último bloco por resolver, o ficheiro
   * inteiro sai da lista visível, como no "Manter" do T20. O bloco tem
   * de existir na fotografia corrente do gestor (a mesma de onde saiu
   * a CodeLens clicada); sem ela, nada muda.
   */
  /** "Manter" um bloco (runtime/editor T42 delegam aqui). */
  keepEditorHunk(file: string, hunkId: string): boolean {
    // Sem entrada no working set (T38, revisão), o bloco pode ser só do
    // metadata; um ficheiro mantido no working set não volta por esta via.
    const working = this.changes.find(file) ?? this.changes.get(file)
    const change = working ?? this.metadataChangeFor(file)
    if (!change || (working && !this.changes.isVisible(working.file))) return false
    const hunks = this.editorChanges.hunksForFile(change.file)
    if (!hunks.some((h) => h.id === hunkId)) return false
    this.editorChanges.markResolved(change.file, hunkId)
    if (hunks.length <= 1) {
      this.keepFileChange(change.file)
    } else {
      this.postFileChanges()
    }
    return true
  }

  /**
   * "Desfazer" de um bloco no editor (T38): repõe só esse hunk —
   * `reverseApplyEditorHunk` (um patch de um hunk só) contra o texto
   * actual do disco — com as mesmas guardas do "Desfazer" do ficheiro
   * (T20/T37): agente ocupado recusa, editor sujo recusa antes e
   * depois da confirmação modal, escrita só com `workspace.fs`, nunca
   * `session.revert`. Se o hunk já não bater no ficheiro actual,
   * recusa sem escrever nada. Depois da escrita a entrada (do working
   * set, ou só do metadata na revisão) passa a só os blocos que restam
   * (`fileChangeWithoutEditorHunk`): o "Desfazer" do ficheiro continua a
   * funcionar sobre o resto. Um
   * bloco de criação que esvazia um ficheiro criado pela sessão apaga
   * o ficheiro, como no "Desfazer" do T20.
   */
  /** "Desfazer" um bloco (runtime/editor T42 delegam aqui). */
  async undoEditorHunk(file: string, hunkId: string): Promise<boolean> {
    const refuse = (message: string): false => {
      this.post({ type: "error", message })
      this.postFileChanges()
      return false
    }
    // Sem entrada no working set (T38, revisão: workspace sem git), o
    // hunk vem do patch do metadata e desfaz-se com as mesmas guardas.
    // A fonte fica fixada já: os ids dos blocos são do patch dessa fonte.
    const working = this.changes.find(file) ?? this.changes.get(file)
    const change = working ?? this.metadataChangeFor(file)
    if (!change || (working && !this.changes.isVisible(working.file))) {
      return refuse("Alteração não encontrada nesta sessão.")
    }
    const fromWorkingSet = working !== undefined
    if (this.busy) {
      return refuse("O agente está ocupado. Espera que termine ou para-o primeiro.")
    }
    const target = this.resolveChangeUri(change.file)
    if (!target) return false
    if (this.hasDirtyTarget(target)) {
      return refuse(`Há alterações não guardadas em "${change.file}": guarda o ficheiro primeiro.`)
    }
    const noLongerMatches = `Não dá para desfazer este bloco de "${change.file}": o bloco já não bate com o ficheiro atual.`
    const snapshot = await this.fileSnapshot(target)
    if (snapshot === undefined) {
      return refuse(noLongerMatches)
    }
    if (!snapshot.exists) return refuse(noLongerMatches)
    const present = editorHunksForChange(change, snapshot.text, {
      excludeIds: this.editorChanges.resolvedIds(change.file),
    })
    if (!present.some((h) => h.id === hunkId)) return refuse(noLongerMatches)

    const sid = this.sessionID
    const confirmed = await vscode.window.showWarningMessage(
      `Desfazer só este bloco de "${change.file}"? O resto das alterações fica como está.`,
      { modal: true },
      "Desfazer bloco",
    )
    if (!confirmed) return false

    // A sessão, o ficheiro ou o buffer podem ter mudado com o modal
    // aberto: repete-se tudo antes de escrever, como no T20/T33. A fonte
    // é a mesma de antes do modal (os ids dos blocos são dela).
    if (this.sessionID !== sid) return false
    if (fromWorkingSet && !this.changes.isVisible(change.file)) return false
    const fresh = fromWorkingSet
      ? this.changes.get(change.file)
      : this.metadataChangeFor(change.file)
    if (!fresh) return false
    if (this.hasDirtyTarget(target)) {
      return refuse(`Há alterações não guardadas em "${fresh.file}": guarda o ficheiro primeiro.`)
    }
    const freshSnapshot = await this.fileSnapshot(target)
    if (!freshSnapshot?.exists) return refuse(noLongerMatches)
    const reverted = reverseApplyEditorHunk(freshSnapshot.text, fresh, hunkId)
    if (reverted === undefined) return refuse(noLongerMatches)

    if (undoActionFor(fresh) === "delete-file" && reverted === "") {
      await vscode.workspace.fs.delete(target)
    } else {
      try {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(target.fsPath)))
      } catch {
        // A pasta já existe (erro comum): a escrita a seguir é quem decide.
      }
      await vscode.workspace.fs.writeFile(target, new TextEncoder().encode(reverted))
    }
    if (fromWorkingSet) {
      const remaining = fileChangeWithoutEditorHunk(fresh, hunkId)
      this.changes.update(fresh.file, remaining)
      // T69: undoing the LAST hunk removes the file from the list, and its
      // comments go with it (the same drop as Manter/Desfazer do ficheiro).
      if (remaining === undefined) {
        this.runtime.diffComments.dropFile(this.id, fresh.file)
      }
    } else {
      // Só do metadata (T38, revisão): a entrada do editor passa a só os
      // blocos que restam (ou sai de vez, sem resto nenhum).
      const remaining = fileChangeWithoutEditorHunk(fresh, hunkId)
      this.replaceMetadataFileChange(fresh.file, remaining)
      // T69: sem blocos restantes, o ficheiro deixa de ser comentável.
      if (remaining === undefined) this.runtime.diffComments.dropFile(this.id, fresh.file)
    }
    this.beforeByKey.delete(fileChangeKey(fresh.file))
    this.fireBeforeChange(fresh.file)
    this.output.appendLine(`[chat] bloco desfeito: ${fresh.file} ${hunkId}`)
    this.postFileChanges()
    return true
  }

  /** "Manter tudo" (T37): tira todos os ficheiros visíveis da lista, sem tocar no disco. */
  private keepAllFileChanges(): void {
    let changed = false
    for (const change of this.changes.visible()) {
      if (this.changes.keep(change.file)) changed = true
      // T69: todos os ficheiros saíram da lista — os comentários caem.
      this.runtime.diffComments.dropFile(this.id, change.file)
    }
    if (changed) this.postFileChanges()
  }

  /**
   * "Desfazer tudo" (T37): uma só confirmação modal para todos os
   * ficheiros visíveis do working set e, depois, as mesmas guardas do
   * "Desfazer" de um ficheiro aplicadas um a um (`prepareUndo`/
   * `performUndo`: editor sujo antes e depois, patch contra o disco,
   * `workspace.fs`, nunca `session.revert`). Os que não derem ficam com
   * a frase de recusa juntada numa mensagem só; a lista republica-se no
   * fim se a sessão ainda for a mesma.
   */
  private async undoAllFileChanges(): Promise<void> {
    const visible = this.changes.visible()
    if (visible.length === 0) return
    if (this.busy) {
      this.post({ type: "error", message: "O agente está ocupado. Espera que termine ou para-o primeiro." })
      return
    }
    const sid = this.sessionID
    const confirmed = await vscode.window.showWarningMessage(
      `Desfazer todas as ${visible.length} alterações? Os ficheiros voltam ao conteúdo anterior (os criados nesta sessão são apagados) e o conteúdo atual pode perder-se.`,
      { modal: true },
      "Desfazer tudo",
    )
    if (!confirmed) return
    const refusals: string[] = []
    let undone = 0
    for (const entry of visible) {
      if (this.sessionID !== sid) break
      if (!this.changes.isVisible(entry.file)) continue
      const current = this.changes.get(entry.file) ?? entry
      const prepared = await this.prepareUndo(current, false)
      if (!("target" in prepared)) {
        if (prepared.refused) refusals.push(prepared.refused)
        continue
      }
      const done = await this.performUndo(current, prepared.target, sid)
      if ("done" in done) undone++
      else if (done.refused) refusals.push(done.refused)
      if ("aborted" in done && done.aborted) break
    }
    this.output.appendLine(`[chat] desfazer tudo: ${undone} de ${visible.length} alteração(ões) desfeita(s)`)
    if (this.sessionID === sid) this.postFileChanges()
    if (refusals.length > 0) {
      this.post({
        type: "error",
        message: `Não deu para desfazer tudo (${undone} de ${visible.length}). ${refusals.join(" ")}`,
      })
    }
  }

  // ---------- Blocos de código (T24) ----------

  /**
   * Fotografia de um ficheiro para o "Aplicar": existe/não existe e o texto;
   * `undefined` se existir mas não der para ler. Só um erro de não
   * encontrado (`FileNotFound`, ver `isFileNotFoundError`) conta como
   * inexistente: qualquer outro erro de `stat` (permissões, transitório
   * sobre um ficheiro que existe) devolve `undefined` e quem chama aborta
   * sem escrever, com a mensagem em português de Portugal "Não foi possível
   * ler …" — tratar esse erro como criação mostraria um diff contra vazio
   * e a escrita seguinte podia sobrescrever o conteúdo real (T33).
   */
  private async fileSnapshot(
    target: vscode.Uri,
  ): Promise<{ exists: boolean; text: string } | undefined> {
    try {
      await vscode.workspace.fs.stat(target)
    } catch (err) {
      if (isFileNotFoundError(err)) return { exists: false, text: "" }
      this.output.appendLine(`[chat] stat de "${target.fsPath}" falhou: ${errorMessage(err)}`)
      return undefined
    }
    try {
      return { exists: true, text: new TextDecoder().decode(await vscode.workspace.fs.readFile(target)) }
    } catch {
      return undefined
    }
  }

  /**
   * "Inserir no cursor" (T24): o código do bloco tal como está
   * desenhado, a substituir a seleção (ou a entrar no cursor) do editor
   * activo, com um único `edit` — um desfazer no editor tira-o todo.
   * Sem editor activo, ou com o bloco vazio, avisa no chat e não toca
   * em nada. Guarda de caminho (T32, a mesma do `openFile`): o editor
   * tem de ser um documento `untitled` (sem título, ainda sem ficheiro)
   * ou um ficheiro `file:` dentro do workspace pelo caminho real;
   * qualquer outro esquema, ou um ficheiro de fora do projeto, é
   * recusado com erro no chat.
   */
  private async insertCodeBlock(text: string): Promise<void> {
    const code = usableCodeText(text)
    if (!code) {
      this.post({ type: "error", message: "O bloco de código está vazio." })
      return
    }
    const editor = vscode.window.activeTextEditor
    if (!editor) {
      this.post({ type: "error", message: "Abre um ficheiro no editor para inserir o código." })
      return
    }
    const uri = editor.document.uri
    // T67: validação desta conversa (worktree ou workspace).
    const folders = this.validationFolders()
    const allowed =
      uri.scheme === "untitled" ||
      (uri.scheme === "file" &&
        folders.length > 0 &&
        isInsideFolders(uri.fsPath, folders, process.platform, realPathResolver))
    if (!allowed) {
      this.post({
        type: "error",
        message:
          "Só dá para inserir código num ficheiro dentro do projeto ou num documento novo sem título.",
      })
      return
    }
    const inserted = await editor.edit((builder) => {
      builder.replace(editor.selection, code)
    })
    if (!inserted) {
      this.post({ type: "error", message: "Não foi possível inserir o código no editor." })
    }
  }

  /**
   * "Aplicar ao ficheiro" (T24): escreve o código do bloco num ficheiro
   * do workspace — mas só depois de mostrar o diff e de o utilizador
   * confirmar nele. O caminho candidato do webview (info string ou
   * linha de cima) passa pela mesma guarda `isInsideFolders` do
   * `openFile`/`resolveChangeUri`; o lado esquerdo do diff é o ficheiro
   * actual e o direito o documento virtual `opencode-apply:` com o
   * código proposto (o mesmo padrão do `opencode-before:` do T20), e a
   * confirmação é modal, com o diff já aberto por baixo. Cancelar não
   * escreve nada. Um documento com alterações por guardar do mesmo
   * ficheiro trava a acção à partida e outra vez depois da confirmação
   * (T33; o diff é contra o disco e a escrita perderia o que está no
   * editor sem guardar), e se o
   * ficheiro mudar entre o diff e a confirmação também não se escreve:
   * o utilizador confirmou um diff que já não é o do ficheiro. Com
   * tudo confirmado, a pasta do ficheiro é criada se faltar (um caminho
   * novo) e o código é escrito tal como está no bloco.
   */
  private async applyCodeBlock(file: string, text: string): Promise<void> {
    if (this.applyingCodeBlock) return
    this.applyingCodeBlock = true
    try {
      const code = usableCodeText(text)
      if (!code) {
        this.post({ type: "error", message: "O bloco de código está vazio." })
        return
      }
      const hint = typeof file === "string" ? file.trim() : ""
      if (!hint) {
        this.post({ type: "error", message: "Este bloco não tem um caminho de ficheiro." })
        return
      }
      const target = this.resolveChangeUri(hint)
      if (!target) return
      if (this.hasDirtyTarget(target)) {
        this.post({
          type: "error",
          message: `Há alterações não guardadas em "${hint}": guarda o ficheiro primeiro.`,
        })
        return
      }
      const snapshot = await this.fileSnapshot(target)
      if (!snapshot) {
        this.post({ type: "error", message: `Não foi possível ler "${hint}".` })
        return
      }
      if (snapshot.exists && snapshot.text === code) {
        this.post({ type: "error", message: "O ficheiro já tem este conteúdo." })
        return
      }
      // O proposto entra no documento virtual ANTES de abrir o diff:
      // é esse documento, servido pelo provider, o lado direito.
      this.proposedByKey.set(fileChangeKey(target.fsPath), code)
      this.beforeEmitter.fire(this.applyUriFor(target.fsPath))
      const label = `${path.basename(target.fsPath)} (proposto)`
      await vscode.commands.executeCommand("vscode.diff", target, this.applyUriFor(target.fsPath), label)
      const confirmed = await vscode.window.showWarningMessage(
        snapshot.exists
          ? `Aplicar as alterações a "${hint}"? O conteúdo actual do ficheiro será substituído.`
          : `Criar o ficheiro "${hint}" com este código?`,
        { modal: true },
        "Aplicar",
      )
      if (confirmed !== "Aplicar") {
        this.output.appendLine(`[chat] aplicar ao ficheiro cancelado: ${hint} (nada foi escrito)`)
        return
      }
      // Depois da confirmação volta a resolver o caminho (a guarda de
      // workspace não envelhece) e a fotografar o ficheiro: se ele
      // mudou desde o diff mostrado, nada se escreve.
      const freshTarget = this.resolveChangeUri(hint)
      if (!freshTarget || freshTarget.fsPath !== target.fsPath) return
      // O documento pode ter ficado sujo com o diff/confirmação abertos:
      // nesse caso também nada se escreve (a mesma guarda do "Desfazer", T33).
      if (this.hasDirtyTarget(freshTarget)) {
        this.post({
          type: "error",
          message: `Há alterações não guardadas em "${hint}": guarda o ficheiro primeiro.`,
        })
        return
      }
      const fresh = await this.fileSnapshot(freshTarget)
      if (!fresh) {
        this.post({ type: "error", message: `Não foi possível ler "${hint}".` })
        return
      }
      if (fresh.exists !== snapshot.exists || fresh.text !== snapshot.text) {
        this.post({
          type: "error",
          message: "O ficheiro mudou desde que o diff foi mostrado; nada foi aplicado.",
        })
        return
      }
      try {
        await vscode.workspace.fs.createDirectory(vscode.Uri.file(path.dirname(freshTarget.fsPath)))
      } catch {
        // A pasta já existe (erro comum): a escrita a seguir é quem decide.
      }
      await vscode.workspace.fs.writeFile(freshTarget, new TextEncoder().encode(code))
      this.output.appendLine(`[chat] código aplicado a: ${freshTarget.fsPath}`)
      void vscode.window.showInformationMessage(`Código aplicado a "${hint}".`)
    } finally {
      this.applyingCodeBlock = false
    }
  }

  /**
   * Terminal do "Correr no terminal" (T24/T32): a instância criada por
   * esta extensão, reutilizada enquanto viver; um terminal novo (com o
   * nome "OpenCode", na primeira pasta do workspace) só quando ainda
   * não há nenhum guardado. Nunca um terminal com o mesmo nome criado
   * pelo utilizador, para o comando não cair num sítio inesperado — a
   * referência limpa-se no `onDidCloseTerminal` do construtor.
   */
  private openCodeTerminal(): vscode.Terminal {
    if (this.runtime.codeTerminal) return this.runtime.codeTerminal
    const folder = vscode.workspace.workspaceFolders?.[0]
    this.runtime.codeTerminal = folder
      ? vscode.window.createTerminal({ name: TERMINAL_NAME, cwd: folder.uri })
      : vscode.window.createTerminal({ name: TERMINAL_NAME })
    return this.runtime.codeTerminal
  }

  /**
   * "Correr no terminal" (T24): só blocos `bash`/`sh`/`powershell`/
   * `ps1`/`cmd` (revalidado aqui pelo núcleo, o webview pode dizer o
   * que quiser). O texto vai para o terminal "OpenCode" SEM executar
   * (`sendText` com `addNewLine=false`) e só é executado — com a nova
   * linha a seguir — depois de uma confirmação modal que mostra o
   * comando. Numa linha só, o comando fica escrito no terminal à
   * vista e cancelar deixa-o por executar, onde o utilizador pode
   * apagá-lo ou corrê-lo à mão. Com várias linhas, a confirmação vem
   * antes de qualquer envio: os newlines internos executariam as
   * linhas do meio assim que o texto fosse enviado, e cancelar não
   * envia nada. Nada disto corre automaticamente: sem clique e sem
   * confirmação, não há execução nenhuma. Bloco acima do limite da
   * prévia (T32): recusa-se à partida, antes de qualquer envio, com a
   * indicação para o copiar à mão — a confirmação nunca mostra um
   * comando truncado em silêncio.
   */
  private async runCodeBlock(language: string, text: string): Promise<void> {
    if (this.confirmingTerminalRun) return
    const code = usableCodeText(text)
    if (!code) {
      this.post({ type: "error", message: "O bloco de código está vazio." })
      return
    }
    if (!isShellLanguage(language) || !prepareRunInTerminal(language, code)) {
      this.post({
        type: "error",
        message: "Correr no terminal só está disponível para blocos bash, sh, powershell, ps1 e cmd.",
      })
      return
    }
    // Acima do limite da prévia não há confirmação possível (T32): a
    // modal teria de truncar o comando em silêncio. Recusa-se antes de
    // marcar a confirmação e antes de qualquer `sendText`, indicando
    // onde ver o texto completo.
    const preview = commandPreview(code)
    if (preview === undefined) {
      this.post({
        type: "error",
        message:
          `Este comando é demasiado longo para a confirmação (mais de ${COMMAND_PREVIEW_MAX_LENGTH} caracteres). ` +
          "Copia o bloco e cola-o no terminal manualmente.",
      })
      return
    }
    this.confirmingTerminalRun = true
    try {
      // Confirmação modal que mostra o comando: o único sítio onde a
      // execução é autorizada. Nos dois caminhos abaixo, o `sendText`
      // com nova linha (o que executa) só vem depois dela devolver
      // "Correr". A prévia é a calculada acima, inteira.
      const confirmRun = async (): Promise<boolean> =>
        (await vscode.window.showWarningMessage(
          `Correr este comando no terminal "${TERMINAL_NAME}"?`,
          { modal: true, detail: preview },
          "Correr",
        )) === "Correr"
      if (code.includes("\n")) {
        // Várias linhas: os newlines internos executariam as linhas do
        // meio assim que o texto fosse enviado — a confirmação vem
        // antes de qualquer `sendText` e cancelar não envia nada.
        if (!(await confirmRun())) {
          this.output.appendLine("[chat] correr no terminal cancelado: nada foi enviado ao terminal")
          return
        }
        const terminal = this.openCodeTerminal()
        terminal.show()
        terminal.sendText(code, false)
        terminal.sendText("", true)
      } else {
        // Uma linha: o texto é enviado SEM executar e fica escrito no
        // terminal à vista, enquanto a confirmação está aberta.
        const terminal = this.openCodeTerminal()
        terminal.show()
        terminal.sendText(code, false)
        if (!(await confirmRun())) {
          this.output.appendLine(
            "[chat] correr no terminal cancelado: o comando ficou por executar no terminal",
          )
          return
        }
        // Só aqui, depois da confirmação, o texto já escrito é executado.
        terminal.sendText("", true)
      }
      this.output.appendLine("[chat] comando corrido no terminal após confirmação")
    } finally {
      this.confirmingTerminalRun = false
    }
  }

  private async openFile(raw: string, startLine?: number, endLine?: number): Promise<void> {
    // T67: base/validação desta conversa (worktree ou workspace).
    const folders = this.validationFolders()
    const folder = this.baseFolder()
    if (folders.length === 0 || !folder) return
    // Remove "@" inicial e os sufixos "#L.." / ":42"; as linhas explícitas
    // da mensagem ganham às do sufixo quando presentes.
    const ref = parseFileRef(raw)
    const p = ref.path
    if (p === "") return
    const target = path.isAbsolute(p) ? vscode.Uri.file(p) : vscode.Uri.joinPath(folder.uri, p)
    const inside = isInsideFolders(target.fsPath, folders, process.platform, realPathResolver)
    if (!inside) {
      this.post({ type: "error", message: "Caminho fora do projeto." })
      return
    }
    try {
      await vscode.workspace.fs.stat(target)
    } catch {
      this.post({ type: "error", message: `Ficheiro não encontrado: ${p}` })
      return
    }
    const doc = await vscode.workspace.openTextDocument(target)
    const editor = await vscode.window.showTextDocument(doc)
    const start = startLine ?? ref.startLine
    if (start !== undefined && start >= 1 && doc.lineCount > 0) {
      const last = doc.lineCount - 1
      const firstLine = Math.min(start - 1, last)
      const requestedEnd = endLine ?? ref.endLine
      const endIdx =
        requestedEnd !== undefined && requestedEnd >= start ? Math.min(requestedEnd - 1, last) : firstLine
      const pos = new vscode.Position(firstLine, 0)
      editor.selection = new vscode.Selection(pos, pos)
      editor.revealRange(
        new vscode.Range(pos, new vscode.Position(endIdx, 0)),
        vscode.TextEditorRevealType.InCenterIfOutsideViewport,
      )
    }
  }

  private async openExternal(raw: string): Promise<void> {
    const url = safeExternalUrl(raw)
    if (url === undefined) {
      this.post({ type: "error", message: "Ligação externa inválida (só http/https)." })
      return
    }
    await vscode.env.openExternal(vscode.Uri.parse(url))
  }

  /**
   * Botão "Agentes" (T44): abre a página do agent-traces com a sessão desta
   * conversa (ou a indicada). A runtime é quem garante o servidor e abre
   * no Simple Browser; um erro fica registado e vai ao chat em pt-PT.
   */
  private async showAgentsFromWebview(sessionID?: string): Promise<void> {
    await this.showAgents(sessionID)
  }

  /**
   * "Ver no trace" de um subagente (T44): o id vem do webview, por isso
   * valida-se contra os subagentes conhecidos desta conversa (sessions
   * filhas das tools `task` que a bridge ligou) antes de abrir — um id
   * arbitrário não abre página nenhuma.
   */
  private async showSubagentTrace(sessionID: string): Promise<void> {
    const wanted = typeof sessionID === "string" ? sessionID.trim() : ""
    if (!wanted) return
    const known = this.runtime.knownChildSessionIDs(this.sessionID)
    if (!known.has(wanted)) {
      this.post({ type: "error", message: "Esse subagente já não está nesta sessão." })
      return
    }
    await this.showAgentsFromWebview(wanted)
  }

  // ----- T63: tarefas em execução -----

  /**
   * Recalcula as tarefas em execução desta conversa das parts que a bridge
   * já viu (ao vivo e do histórico), com o início de cada uma quando a
   * bridge o conhece, e envia a fotografia ao webview (`runningTasks`):
   * alimenta a pílula "N tarefas" e a lista do `/tasks`. Vazia esconde a
   * pílula. Sem bridge/sessão, esvazia sem postar.
   */
  private refreshRunningTasks(): void {
    const bridge = this.bridge
    const sid = this.sessionID
    if (!bridge?.sessionParts || !sid) {
      if (this.runningTaskList.length > 0) {
        this.runningTaskList = []
        this.post({ type: "runningTasks", tasks: [] })
      }
      return
    }
    const parts = bridge.sessionParts(sid)
    const starts = new Map<string, number>()
    if (bridge.toolStartedAt) {
      for (const part of parts) {
        const at = bridge.toolStartedAt(part.id)
        if (at !== undefined) starts.set(part.id, at)
      }
    }
    // Sessão parada não tem tarefas a correr: uma part que ficou "running"
    // no histórico (volta interrompida) não pode acender a pílula.
    const next = this.busy ? runningTasks(parts, starts) : []
    const key = (list: RunningTask[]): string =>
      list.map((t) => `${t.kind}:${t.partID}:${t.sessionID ?? ""}:${t.canStop}`).join("|")
    if (key(next) === key(this.runningTaskList)) return
    this.runningTaskList = next
    this.post({
      type: "runningTasks",
      tasks: next.map((t): UiRunningTask => ({
        kind: t.kind,
        partID: t.partID,
        messageID: t.messageID,
        title: t.title,
        ...(t.sessionID ? { sessionID: t.sessionID } : {}),
        ...(t.startedAt !== undefined ? { startedAt: t.startedAt } : {}),
        canStop: t.canStop,
      })),
    })
  }

  /**
   * `/tasks` e clique na pílula "N tarefas" (T63): QuickPick com cada
   * tarefa em execução desta conversa (tempo decorrido, "Parar" só nos
   * subagentes com sessão conhecida — o bash não tem endpoint de paragem
   * no SDK v1, só "Ver"). Esc/cancelar não toca em nada; "Ver" rola até ao
   * bloco da tool no chat (abrir o trace é o botão da própria linha).
   *
   * Probe T63 (servidor real 1.19.6, harness/.tmp/probe-T63/probe.mjs):
   * abortar a sessão FILHA com `session.abort` NÃO aborta a volta do pai —
   * a part `task` fica em erro ("Task cancelled"), o pai continua `busy`,
   * recebe parts novas e acaba no seu `idle`, sem `session.error` do pai.
   * Por isso "Parar" está rotulado só "Parar", sem aviso de paragem total.
   */
  private async showTasks(): Promise<void> {
    this.refreshRunningTasks()
    const tasks = this.runningTaskList
    if (tasks.length === 0) {
      void vscode.window.showInformationMessage("Não há tarefas em execução nesta conversa.")
      return
    }
    const now = Date.now()
    type TaskPick = { task: RunningTask; action: "stop" | "view" }
    const items: (vscode.QuickPickItem & { pick?: TaskPick })[] = []
    for (const task of tasks) {
      const elapsed = taskElapsedLabel(task, now)
      const kindLabel = task.kind === "subagent" ? "Subagente" : "Bash"
      const base: vscode.QuickPickItem & { pick?: TaskPick } = {
        label: task.title,
        description: elapsed ? `${kindLabel} · ${elapsed}` : kindLabel,
        detail: task.kind === "bash" ? "Não dá para parar uma ferramenta bash isolada." : undefined,
        pick: undefined,
      }
      items.push({ ...base, label: `Ver: ${task.title}`, pick: { task, action: "view" } })
      if (task.canStop && task.sessionID) {
        items.push({ ...base, label: `Parar: ${task.title}`, pick: { task, action: "stop" } })
      }
    }
    const pick = await vscode.window.showQuickPick(items, {
      title: "Tarefas em execução",
      placeHolder: "Escolhe uma tarefa para ver ou parar",
    })
    if (!pick?.pick) return
    const { task, action } = pick.pick
    // Revalida contra o estado actual: a tarefa pode ter acabado com a lista aberta.
    this.refreshRunningTasks()
    const current = this.runningTaskList.find((t) => t.partID === task.partID && t.kind === task.kind)
    if (!current) {
      this.post({ type: "error", message: "Essa tarefa já acabou." })
      return
    }
    if (action === "view") {
      await this.focusConversation()
      this.post({ type: "scrollToPart", partID: current.partID })
      return
    }
    await this.stopTask(current.sessionID)
  }

  /**
   * "Parar" de uma tarefa (T63): o id vem do webview/QuickPick, por isso
   * valida-se contra as filhas a correr DESTA conversa (derivadas das parts
   * da bridge) antes de `bridge.abort` — um id arbitrário, de outra conversa
   * ou já concluído não aborta nada. Probe T63: abortar a filha não aborta
   * o pai (ver `showTasks`); a part `task` fica em erro e o pai continua.
   */
  private async stopTask(sessionID: unknown): Promise<void> {
    const wanted = typeof sessionID === "string" ? sessionID.trim() : ""
    if (!wanted) return
    const bridge = this.bridge
    const sid = this.sessionID
    if (!bridge?.sessionParts || !sid) {
      this.post({ type: "error", message: "Sem ligação ao servidor." })
      return
    }
    this.refreshRunningTasks()
    const parts = bridge.sessionParts(sid)
    if (!isRunningChildSession(parts, wanted) && !this.runningTaskList.some((t) => t.sessionID === wanted)) {
      this.post({ type: "error", message: "Esse subagente já não está em execução nesta conversa." })
      return
    }
    try {
      await bridge.abort(wanted)
    } catch (err) {
      this.output.appendLine(`[chat] parar subagente ${wanted} falhou: ${errorMessage(err)}`)
      this.post({ type: "error", message: "Não deu para parar esse subagente." })
      return
    }
    // A volta do pai continua (probe T63): nada mais a fazer — a part `task`
    // chega em erro pelos eventos e a fotografia de tarefas actualiza-se.
    this.refreshRunningTasks()
  }

  /**
   * Notificação de conversa de fundo (T63): chamada UMA vez por turno no
   * primeiro `idle` (vários `idle` chegam por turno), só quando o anfitrião
   * NÃO está visível, a definição `opencodeChat.notifyOnFinish` está ligada,
   * a volta correu (`busy` armado) e não foi parada pelo utilizador nem é
   * replay/resync (sem `busy` visto, nada notifica). "Abrir" foca esta
   * conversa. Reentrância de outros tracks no mesmo bloco `idle` é segura:
   * esta chamada não toca em fila, diff nem barra do plano.
   */
  private maybeNotifyTurnFinished(): void {
    const armed = this.turnNotificationArmed
    const aborted = this.turnAbortedByUser
    // Desarma sempre: os `idle` repetidos a seguir não voltam a notificar.
    this.turnNotificationArmed = false
    this.turnAbortedByUser = false
    if (!armed || aborted) return
    if (this.disposed || !this.notifyOnFinishSetting()) return
    if (this.hostVisible?.() ?? true) return
    const title = this.sessionTitle?.trim() || "Nova sessão"
    this.lastFinishNotice = `Concluído: ${title}`
    void vscode.window.showInformationMessage(`Concluído: ${title}`, "Abrir").then((choice) => {
      if (choice === "Abrir") void this.focusConversation()
    })
  }

  // ---------- Eventos do servidor ----------

  /** Evento da bridge encaminhado pela runtime só para esta conversa (T42). */
  onEvent(ev: BridgeEvent): void {
    if (ev.kind === "disconnected") {
      // Um `message.updated` perdido na queda não volta pela reconexão: os
      // provisórios pendentes já não podem ser associados com segurança
      // (o id real seguinte seria de outra mensagem), por isso a fila cai.
      this.pendingUserMessages.clear()
      // O "a trabalhar…" (T60) também não sobrevive à queda da ligação.
      this.hideAllInlineWorking()
      this.inlineRequests.clear()
      this.setServerActivity("reconnecting")
      this.post({ type: "status", state: "error", message: "Ligação perdida, a reconectar…" })
      return
    }
    if (ev.kind === "connected") {
      // O resync acerta busy/ready pelo estado real da sessão; até lá, pronto.
      this.setServerActivity(this.busy ? "busy" : "ready")
      void this.resync()
      return
    }
    const sid = ev.kind === "permission" || ev.kind === "question" ? ev.request.sessionID : ev.sessionID
    // Resolução de um pedido de subagente que esta conversa tem pendente.
    const subagentResolution =
      (ev.kind === "permissionResolved" && sid !== this.sessionID && this.pending.get(ev.permissionID) !== undefined) ||
      (ev.kind === "questionResolved" && this.questions.has(ev.questionID))
    // Eventos sem sessão só valem enquanto está ocupado.
    if (!subagentResolution && (sid === undefined ? !this.busy : sid !== this.sessionID)) return
    if (ev.kind === "error" && !isAbortError(ev)) this.staleIdleUntil = 0
    if (ev.kind === "status") {
      if (ev.state === "busy") {
        this.staleIdleUntil = 0
        // T63: volta nova a correr — arma a notificação de fim (uma só vez).
        this.turnNotificationArmed = true
        this.turnAbortedByUser = false
      } else if (Date.now() < this.staleIdleUntil) return
      this.busy = ev.state === "busy"
      this.setServerActivity(ev.state === "busy" ? "busy" : "ready")
      // T63: ocupado/parado muda a lista de tarefas (parada = nenhuma).
      this.refreshRunningTasks()
    }
    // T62: um erro abortado tardio da volta antiga (depois de um "Parar e
    // enviar") não marca a volta nova como abortada: dentro da janela do
    // envio novo (`staleIdleUntil`), o `aborted: true` é da volta anterior.
    const staleAborted =
      ev.kind === "error" && ev.aborted === true && Date.now() < this.staleIdleUntil
    // Erro de quota ou `session.error` pausa a fila (revisão T18) ANTES de
    // qualquer dreno: no caso da quota a bridge emite este erro e logo a
    // seguir um `idle` a cancelar o pedido, e drenar nesse `idle` mandava a
    // mensagem seguinte para o mesmo modelo esgotado. A decisão é pura
    // (`shouldPauseQueueOnError`); aqui só se aplica. O webview fica a saber
    // com o `queueChanged` que vem a seguir ao erro mostrado.
    // Um abort nunca pausa: o "Parar" já limpou a fila, e no "Parar e
    // enviar" (T55) ela continua sozinha no `idle` da mensagem nova.
    if (ev.kind === "compacted") {
      // The server compacted this session by itself (`session.compacted`):
      // the rule text left the context, so the per-session record is cleared
      // and matching rules are attached again on the next prompt (T66).
      this.ruleTracker.clear(ev.sessionID)
      return
    }
    const pausesQueue =
      ev.kind === "error" &&
      !ev.aborted &&
      shouldPauseQueueOnError({ errorKind: ev.errorKind, sessionError: ev.sessionError })
    if (ev.kind === "error" && !staleAborted) this.stopTurnAborted = true
    if (pausesQueue) this.messageQueue.pause()
    // A volta que este erro cancelou não abre diff nenhum no fim (T22):
    // a espera mais antiga desta sessão cai já, antes do `idle` a seguir.
    if (ev.kind === "error" && ev.sessionID && (pausesQueue || (ev.aborted && ev.sessionError))) {
      // Inline (T60): a volta cancelada também tira o "a trabalhar…".
      const dropped = this.inlineRequests.dropOldest(ev.sessionID)
      if (dropped) this.hideInlineWorking(dropped.id)
    }
    this.forward(ev)
    // T63: uma part tool ao vivo pode criar/acabar uma tarefa em execução
    // (subagente/bash): a fotografia da pílula e da lista actualiza-se já.
    if (ev.kind === "part" && ev.part.type === "tool") this.refreshRunningTasks()
    if (pausesQueue) this.postQueue()
    // Ao passar a idle, a mensagem seguinte em fila é enviada (T18) — salvo
    // fila pausada, que o `drainQueue` recusa drenar (revisão T18). O `idle`
    // marca também o fim da volta inline mais antiga, antes do dreno: o
    // "a trabalhar…" sai aqui, sem esperar pela fotografia do diff.
    if (ev.kind === "status" && ev.state === "idle") {
      const ended = this.inlineRequests.onIdle(ev.sessionID)
      if (ended) this.hideInlineWorking(ended.id)
      // Fim de turno (T70): corrida da linha de estado em fundo; vários
      // `idle` seguidos colapsam numa só corrida (corredor) e nunca atrasam
      // o turno nem o dreno da fila.
      this.requestStatusLine()
      // A volta acabou (T41): a variante ao vivo só vale até aqui.
      this.liveTurnVariant = undefined
      // Fim de um turno Plan com texto (T56): mostra a barra de revisão
      // com o plano acabado de chegar — antes do dreno, para o próximo
      // envio não apagar o estado por baixo da leitura do histórico.
      const handoff = this.abortHandoff
      if (!handoff) void this.notePlanTurnFinished()
      this.liveTurnAgent = undefined
      // T63: conversa de fundo que acabou a volta — UMA notificação por turno
      // (o desarme está em maybeNotifyTurnFinished). Não mexe neste bloco.
      if (!handoff) this.maybeNotifyTurnFinished()
      if (handoff) handoff()
      else {
        // T62: com fila, a fila vai primeiro e o `Stop` espera pelo fim da
        // última volta; sem fila, o `Stop` corre agora (uma vez por volta).
        if (this.messageQueue.size > 0) void this.drainQueue()
        else void this.runStopHook()
      }
    }
  }

  private forward(ev: Exclude<BridgeEvent, { kind: "disconnected" | "connected" }>): void {
    switch (ev.kind) {
      case "userMessage": {
        // Primeira mensagem vinda do servidor (T35): o seu `time.created`
        // pode ser o início da sessão quando nada foi enviado desta vista.
        this.noteFirstUserMessage(ev.createdAt)
        // `onEvent` já filtrou para a sessão activa; aqui associa-se o id
        // real ao provisório mais antigo pendente e avisa-se o webview para
        // trocar o id da bolha (T17). Sem pendente (slash/comando do
        // projeto) a associação devolve undefined e nada se envia.
        const association = this.pendingUserMessages.associate(ev.sessionID, ev.messageID)
        if (!association) return
        // Chips da bolha passam do provisório para o id real (T54): o
        // editor inline lê-os por `messageID` sem depender da vista.
        const bubbleChips = this.userBubbleChips.get(association.tempID)
        if (bubbleChips !== undefined) {
          this.userBubbleChips.delete(association.tempID)
          this.userBubbleChips.set(association.messageID, bubbleChips)
        }
        return this.post({ type: "userMessageID", tempID: association.tempID, messageID: association.messageID })
      }
      case "part": {
        this.usage.addPart(ev.part)
        // Diff inline (T37): completa o diff pela reserva do working set
        // quando o metadata não o traz; sem reserva conhecida, a part
        // fica à espera e é reenviada quando o `session.diff` chegar.
        // Nos `step-finish`, carimba a variante da volta ao vivo (T41).
        const enriched = this.enrichStepFinish(this.enrichToolPart(ev.part), this.liveTurnVariant)
        this.rememberDiffBackfill(enriched)
        // Editor sem git (T38, revisão): o diff do metadata guarda-se para
        // as decorações mesmo sem entrada no working set.
        this.rememberMetadataDiff(ev.part, enriched)
        this.post({
          type: "partUpdate",
          part: enriched,
          ...(ev.createdAt !== undefined ? { createdAt: ev.createdAt } : {}),
        })
        // `step-finish` é o fim de uma resposta: actualiza tokens/custo (T15).
        if (ev.part.type === "step-finish") this.postUsage()
        // T62: tool ao vivo concluída corre o `PostToolUse` (sem bloquear o fluxo).
        if (ev.part.type === "tool" && ev.part.status === "completed") {
          this.notePostToolUse(ev.part)
        }
        return
      }
      case "delta":
        return this.post({
          type: "partDelta",
          partID: ev.partID,
          messageID: ev.messageID,
          partType: ev.partType,
          delta: ev.delta,
        })
      case "permission":
        this.pending.add(ev.request)
        return this.offerPermission(ev.request)
      case "permissionResolved":
        this.pending.resolve(ev.permissionID)
        this.autoReplied.delete(ev.permissionID)
        return this.post({ type: "permissionResolved", permissionID: ev.permissionID })
      case "question":
        return this.offerQuestion(ev.request)
      case "questionResolved":
        this.questions.delete(ev.questionID)
        this.noteQuestionEvent(
          `resolved:${ev.questionID}:${ev.answers ? JSON.stringify(ev.answers) : "rejected"}`,
        )
        return this.post(
          ev.answers
            ? { type: "questionResolved", questionID: ev.questionID, answers: ev.answers }
            : { type: "questionResolved", questionID: ev.questionID },
        )
      case "status":
        return this.post({ type: "status", state: ev.state })
      case "compacted":
        // Already handled in `onEvent` (clearing the rule record); nothing
        // to show in the webview.
        return
      case "todos":
        this.todos = ev.todos
        return this.post({ type: "todos", todos: ev.todos })
      case "diff": {
        // `session.diff` (T20): fotografia nova das alterações da sessão;
        // substitui a lista (sem ressuscitar as mantidas sem mudança),
        // refresca os documentos virtuais abertos e recalcula os "antes"
        // contra o disco (o refresh republica a lista com os conflitos).
        this.changes.replace(ev.sessionID, ev.files)
        this.postFileChanges()
        // Diff inline (T37): as parts de edição já mostradas sem diff
        // ganham-no agora da reserva do working set.
        this.backfillPartDiffs()
        for (const f of ev.files) this.fireBeforeChange(f.file)
        void this.refreshResolvedBefores(ev.sessionID)
        // Fim da volta inline (T22): esta fotografia pode ser a que faltava
        // para abrir o diff do ficheiro, pelo `viewFileDiff` do T20.
        this.resolveInlineDiff(ev.sessionID, ev.files)
        return
      }
      case "error":
        // Um abort pedido pelo utilizador ("Parar", Esc, ou o "Parar e
        // enviar" de T55) não é um erro para mostrar: a volta parou porque
        // foi mandada parar. A pausa da fila já foi aplicada em `onEvent`.
        if (isAbortError(ev)) return
        return this.post({ type: "error", message: ev.message })
    }
  }
}

/**
 * Runtime partilhada (T42): uma ligação ao servidor para todas as
 * conversas. Guarda o que é único — a bridge e a sua subscrição, o
 * catálogo de modelos de cada ligação, o mapa de esforços guardados, o
 * emissor dos documentos virtuais `opencode-before:`/`-patch:`/`-apply:`,
 * o terminal do "Correr no terminal" e o gestor de decorações/CodeLens do
 * editor (que regista comandos globais e por isso não se multiplica) — e
 * encaminha cada evento da bridge só ao controlador dono da sessão
 * (`routeEvent` em `core/conversations.ts`): um evento da sessão A nunca
 * pinta no separador B. A sidebar é a conversa principal para a barra de
 * estado; sem sidebar (arranque directo de um separador), vale a primeira.
 */
export class ChatRuntime implements vscode.TextDocumentContentProvider, vscode.Disposable {
  /** Propriedade controlador ↔ sessão (lógica pura em `core/conversations.ts`). */
  readonly registry = new ConversationRegistry()
  private readonly controllers = new Map<string, ConversationController>()
  /** A bridge da ligação actual; `undefined` entre ligações. */
  bridge: IOpencodeBridge | undefined
  /** Catálogo da ligação actual (`config.providers`), uma leitura por ligação. */
  catalog: ProviderCatalog | undefined
  catalogPromise: Promise<ProviderCatalog> | undefined
  // T73: last known alias data of the current bridge (per provider), the
  // in-flight refresh (shared) and its cache stamp. Cleared with the
  // bridge in `disposeBridge`; a provider that stops answering loses its
  // aliases (a stale "agora:" would be a lie).
  private aliasData: Map<string, ProviderAliases> = new Map()
  private aliasesInFlight: Promise<void> | undefined
  private aliasesFetchedAt = 0
  /** Esforço guardado por modelo (T41), persistido no `workspaceState`. */
  effortByModel: Record<string, string>
  /** Marcadores por sessão (T50), persistidos no `workspaceState`. */
  bookmarks: Bookmark[] = []
  /**
   * Diff comments (T69): ONE manager for the whole extension (shared with
   * worktree runtimes). Reviewed marks (T69) are NOT cached here: the
   * main and worktree runtimes share `workspaceState`, so each read goes
   * to the state (`cleanReviewedStore(workspaceState.get(REVIEWED_KEY))`).
   */
  readonly diffComments: DiffCommentsManager
  /** Organização das sessões (T57): fixadas/arquivadas por id, persistida no `workspaceState`. */
  sessionMeta: Record<string, SessionMeta> = {}
  /** Decorações/CodeLens do editor (T38): um só gestor para todas as conversas. */
  readonly editorChanges: EditorChangesManager
  /** Avisos de mudança dos documentos virtuais (T20/T24). */
  readonly beforeEmitter = new vscode.EventEmitter<vscode.Uri>()
  readonly onDidChange = this.beforeEmitter.event.bind(this.beforeEmitter)
  /**
   * O terminal criado por esta extensão para o "Correr no terminal" (T32):
   * só esta instância é reutilizada — nunca um terminal com o mesmo nome
   * criado pelo utilizador. Limpa no `onDidCloseTerminal` dessa instância.
   */
  codeTerminal: vscode.Terminal | undefined
  /** Aviso de mudança de sessão de uma conversa (o anfitrião actualiza o título do separador). */
  onSessionChanged: ((controller: ConversationController) => void) | undefined
  /** Abre uma sessão já existente num separador (T47), dado pelo ChatPanelManager. */
  openSessionInEditor: ((sessionID: string, title?: string) => Promise<void>) | undefined
  private connectingBridge: Promise<void> | undefined
  /** Incrementa a cada dispose/restart: um connect antigo não pode atribuir estado. */
  private generation = 0
  /** Cadeia que serializa a atribuição de sessões iniciais (uma de cada vez). */
  private assignChain: Promise<void> = Promise.resolve()
  /** Cadeia que serializa a limpeza das sessões antigas (uma de cada vez). */
  private pruneChain: Promise<void> = Promise.resolve()
  /** Sessões temporárias (commit/terminal) ainda a correr (T60): pedidos aqui são rejeitados. */
  readonly tempSessionIDs = new Set<string>()
  /** Sessões filhas (subagentes) -> pai, aprendidas ao encaminhar permissões. */
  readonly ancestry = new SessionAncestry()
  /** "Permitir sempre" por conversa (sessão raiz), herdados pelos subagentes. */
  readonly grants = new InheritedGrants()
  /**
   * Servidor do agent-traces para o botão "Agentes" (T44): único para todas
   * as conversas (um processo no máximo; para só no `deactivate` o que ele
   * arrancou). Vive na runtime, como a bridge; nasce no construtor porque
   * `output` é parâmetro do construtor.
   */
  readonly traces: TracesServer
  /**
   * Geração do grafo do projeto (graphify, T45): único para todas as
   * conversas (uma corrida extract/cluster/update de cada vez); reinicia
   * o servidor no fim para o MCP ser apanhado. Vive na runtime, como a
   * bridge e o `traces`.
   */
  readonly graphBuilder: GraphBuilder
  /**
   * Corredor de hooks do ciclo de vida (T62): único para todas as conversas
   * (lê o ficheiro a cada uso, aprova por hash do conteúdo). Nasce aqui
   * como a bridge e o `traces`.
   */
  readonly hookRunner: HookRunner
  /**
   * Dictation controller (T71): ONE in the whole extension, created
   * in `extension.ts` `activate()` and handed to every runtime
   * (shared with worktree runtimes, T67). NOT owned/disposed here:
   * disposing a runtime stops only a dictation its conversations own.
   */
  readonly dictation: DictationController
  /**
   * Saída recente por terminal (T58, `@terminal`): uma só subscrição por
   * runtime (nunca por conversa — o aviso de listeners workspace duplicados).
   * Só com shell integration activo é que há saída para ler; sem ela, o
   * anexo cai para a selecção do terminal quando existe.
   */
  private readonly terminalRaw = new Map<vscode.Terminal, string>()
  private readonly termStartSub: vscode.Disposable
  private readonly exitSub: vscode.Disposable
  private readonly terminalCloseSub: vscode.Disposable
  private disposed = false

  /**
   * T67: runtime de worktree ligada a um segundo servidor. `undefined`
   * no servidor principal (o comportamento é exactamente o de hoje).
   * The shared dictation controller (T71) rides in the same options.
   */
  readonly worktreeOptions: RuntimeOptions | undefined
  /** T67: true quando esta runtime criou o seu `editorChanges` (principal). */
  private readonly ownsEditorChanges: boolean

  constructor(
    readonly context: vscode.ExtensionContext,
    readonly server: IOpencodeServer,
    private readonly makeBridge: MakeBridge,
    readonly output: vscode.OutputChannel,
    /** Barra de estado (T26): recebe a fotografia do controlador principal. */
    private readonly onStatusBar?: (snapshot: StatusBarSnapshot) => void,
    /** T67: opções da runtime (worktree + ditado partilhado); ausente na principal salvo o ditado. */
    worktreeOptions?: RuntimeOptions,
  ) {
    this.worktreeOptions = worktreeOptions
    this.ownsEditorChanges = !worktreeOptions?.sharedEditorChanges
    this.traces = new TracesServer(output)
    this.graphBuilder = new GraphBuilder(output, () => this.restart())
    this.hookRunner = new HookRunner(context, output, this.worktreeRoot)
    this.dictation = worktreeOptions?.dictation ?? (() => { throw new Error("ChatRuntime requires the shared DictationController (extension.ts).") })()
    // Diff comments (T69): ONE manager per extension; the main runtime
    // creates it, worktree runtimes share the handed-in one.
    this.diffComments = worktreeOptions?.diffComments ?? (() => { throw new Error("ChatRuntime requires the shared DiffCommentsManager (extension.ts).") })()
    this.effortByModel = cleanEffortByModel(this.context.workspaceState.get(EFFORT_BY_MODEL_KEY))
    // Marcadores por sessão (T50): mesma guarda partilhada que os esforços.
    this.bookmarks = cleanBookmarks(this.context.workspaceState.get(BOOKMARKS_KEY))
    // Organização das sessões (T57): metadados do cliente por id de sessão.
    this.sessionMeta = cleanSessionMeta(this.context.workspaceState.get(SESSION_META_KEY))
    // Quick chats (T60): ids que ficaram por apagar (janela fechada ou
    // servidor em baixo) — saem na próxima ligação (`doConnect`).
    this.quickPendingDelete = cleanPendingDeleteIDs(
      this.context.workspaceState.get(QUICK_CHAT_PENDING_KEY),
    )
    this.exitSub = server.onUnexpectedExit((detail) => {
      this.output.appendLine(`[chat] servidor terminou: ${detail}`)
      this.disposeBridge()
      this.primaryController()?.setServerActivity("error")
      for (const c of this.controllers.values()) {
        c.sendToWebview({
          type: "status",
          state: "error",
          message: "O servidor OpenCode terminou. Usa 'OpenCode: Reiniciar servidor'.",
        })
      }
    })
    // T67: a runtime de worktree reutiliza a captura de terminais da
    // principal (uma subscrição só, T58); a principal fica como hoje.
    this.termStartSub = worktreeOptions?.sharedTerminalCapture
      ? new vscode.Disposable(() => undefined)
      : vscode.window.onDidStartTerminalShellExecution((event) => {
          void this.captureTerminalExecution(event.terminal, event.execution)
        })
    this.terminalCloseSub = worktreeOptions?.sharedTerminalCapture
      ? new vscode.Disposable(() => undefined)
      : vscode.window.onDidCloseTerminal((terminal) => {
          if (terminal === this.codeTerminal) this.codeTerminal = undefined
          this.terminalRaw.delete(terminal)
        })
    // T67: runtime de worktree partilha o gestor do editor (regista
    // comandos globais e decorações — não pode multiplicar-se). Quem
    // chama fornece o da runtime principal; o `host` dele agrega as
    // mudanças das runtime principais — os ficheiros de worktree entram
    // pelo working set via `controllerForFile` do dono (ver o desenho
    // em `src/worktrees.ts`).
    if (worktreeOptions?.sharedEditorChanges) {
      this.editorChanges = worktreeOptions.sharedEditorChanges
    } else
    // Decorações/CodeLens (T38) agregadas: o gestor pinta a união das
    // conversas e cada clique volta ao controlador dono do ficheiro.
    this.editorChanges = new EditorChangesManager(
      {
        editorChanges: () => this.allEditorFileChanges(),
        resolveUri: (file) => this.controllerForFile(file)?.resolveChangeUri(file, false),
        keepFile: (file) => this.controllerForFile(file)?.keepFileChange(file),
        keepHunk: (file, hunkId) =>
          this.controllerForFile(file)?.keepEditorHunk(file, hunkId) ?? false,
        undoFile: (file) => this.controllerForFile(file)?.undoFileChange(file) ?? Promise.resolve(),
        undoHunk: (file, hunkId) =>
          this.controllerForFile(file)?.undoEditorHunk(file, hunkId) ?? Promise.resolve(false),
        viewDiff: (file) => this.controllerForFile(file)?.viewFileDiff(file) ?? Promise.resolve(),
        log: (message) => this.output.appendLine(message),
      },
      vscode.Uri.joinPath(this.context.extensionUri, "media", "removed.svg"),
    )
  }

  /** T67: raiz da worktree desta runtime, ou `undefined` na principal. */
  get worktreeRoot(): string | undefined {
    return this.worktreeOptions?.worktreeRoot
  }

  /**
   * T67: pastas a validar com `isInsideFolders` para esta runtime: a
   * raiz da worktree quando há uma (a conversa só toca ficheiros dela),
   * senão as pastas do workspace — o comportamento de hoje na principal.
   */
  validationFolders(): string[] {
    const root = this.worktreeRoot
    if (root) return [root]
    return (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath)
  }

  /** Últimas linhas da saída capturada de um terminal (T58), sem sequências ANSI. */
  terminalOutputLines(terminal: vscode.Terminal): string[] {
    return stripAnsi(this.terminalRaw.get(terminal) ?? "")
      .replace(/\r\n/g, "\n")
      .replace(/\r/g, "\n")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .slice(-TERMINAL_MAX_LINES)
  }

  /** Lê a saída de um comando do terminal (T58) e guarda as últimas linhas. */
  private async captureTerminalExecution(
    terminal: vscode.Terminal,
    execution: vscode.TerminalShellExecution,
  ): Promise<void> {
    try {
      // Guarda ao ritmo da leitura e só a cauda: um servidor de
      // desenvolvimento não acaba nunca e a saída dele já serve a meio.
      for await (const data of execution.read()) {
        if (this.disposed) return
        const raw = (this.terminalRaw.get(terminal) ?? "") + data
        this.terminalRaw.set(
          terminal,
          raw.length > TERMINAL_RAW_MAX * 2 ? raw.slice(-TERMINAL_RAW_MAX) : raw,
        )
      }
    } catch {
      // Sem leitura possível: o anexo cai para a selecção do terminal.
    }
  }

  /** Cria e regista um controlador (sidebar ou separador) nesta runtime. */
  createController(id: string, options: ConversationOptions): ConversationController {
    if (!this.registry.register(id)) throw new Error(`Conversa já registada: ${id}`)
    const controller = new ConversationController(this, id, options)
    this.controllers.set(id, controller)
    this.refreshStatusBar()
    return controller
  }

  /** A conversa principal: a sidebar se existir, senão a primeira registada. */
  primaryController(): ConversationController | undefined {
    return this.controllers.get("sidebar") ?? this.controllers.values().next().value
  }

  /** Controladores registados, por ordem de criação (a sidebar primeiro). */
  allControllers(): ConversationController[] {
    return [...this.controllers.values()]
  }

  /**
   * Sessões filhas conhecidas de uma conversa (T44, "Ver no trace"): as
   * ligadas às tools `task` que a bridge já resolveu para a sessão pai.
   * Sem sessão (`undefined`) devolve o vazio — o webview só pode pedir
   * traces de subagentes que ele próprio viu renderizados nela.
   */
  knownChildSessionIDs(sessionID: string | undefined): Set<string> {
    if (!sessionID) return new Set()
    return new Set(this.bridge?.childSessionIDs?.(sessionID) ?? [])
  }

  /** Controlador dono de um ficheiro no editor (primeiro com alteração dele). */
  controllerForFile(file: string): ConversationController | undefined {
    for (const c of this.controllers.values()) {
      if (c.documentChangeFor(file)) return c
    }
    return this.primaryController()
  }

  /** Alterações agregadas de todas as conversas para o gestor do editor. */
  private allEditorFileChanges(): FileChange[] {
    if (this.controllers.size === 0) return []
    const all = [...this.controllers.values()].flatMap((c) => c.editorFileChanges())
    return mergeFileChanges(all)
  }

  /** Repinta a barra de estado com a fotografia do controlador principal. */
  refreshStatusBar(): void {
    // T67: a barra de estado é da runtime principal; uma runtime de
    // worktree nunca a pinta (não luta com a principal). O callback é
    // da construção — aqui só se ignora quando há worktree.
    if (this.worktreeRoot) return
    const primary = this.primaryController()
    if (primary) this.onStatusBar?.(primary.statusSnapshot())
  }

  /**
   * Fotografia do grafo do projeto (T45), da primeira pasta do workspace:
   * existência do `graph.json`, commit do relatório contra o `HEAD` e
   * rótulos da pílula. Sem pasta aberta, `missing`.
   */
  async graphSnapshot(): Promise<import("./protocol").UiGraphState> {
    // T67: a runtime de worktree lê o grafo da sua própria árvore
    // (graphify-out vive lá); a principal mantém a primeira pasta.
    const workspace = this.worktreeRoot ?? vscode.workspace.workspaceFolders?.[0]?.uri.fsPath
    const snap = await readGraphSnapshot(workspace)
    return snap.state
  }

  /** Repinta a pílula do grafo em todas as conversas (T45). */
  async refreshGraphPill(): Promise<void> {
    const state = await this.graphSnapshot()
    for (const c of this.controllers.values()) {
      c.sendToWebview({ type: "graphChanged", graph: state })
    }
  }

  /** Uma conversa mudou actividade/modelo: só a principal pinta a barra. */
  emitStatusBarFor(controller: ConversationController): void {
    if (controller === this.primaryController()) this.refreshStatusBar()
  }

  /**
   * Última conversa focada (T49): os anfitriões avisam ao ganhar foco
   * (`WebviewPanel.active`/`onDidChangeViewState`, `WebviewView.visible`)
   * para a navegação do transcript saber onde está o utilizador sem
   * duplicar a conversa da sidebar em vários `primaryController()`s.
   */
  private lastFocusedControllerID: string | undefined

  /** Marca uma conversa como a que o utilizador focou por último (T49). */
  noteFocusedController(id: string): void {
    if (this.controllers.has(id)) this.lastFocusedControllerID = id
  }

  /** É esta conversa a última focada? (T49, para o painel dizer se está active) */
  isLastFocused(id: string): boolean {
    return this.lastFocusedControllerID === id
  }

  /**
   * Conversa visível (T49): a que o utilizador está a ver agora — a última
   * focada quando ainda existe e não está desligada; sem registo, a
   * principal (sidebar). É para ela que vão os comandos de navegação do
   * transcript, para nunca saltar no sítio errado com vários separadores.
   */
  activeController(): ConversationController | undefined {
    const last = this.lastFocusedControllerID
      ? this.controllers.get(this.lastFocusedControllerID)
      : undefined
    return last && !last.isDisposed ? last : this.primaryController()
  }

  /**
   * Encaminha um pedido de navegação (T49) à conversa visível: abre a barra
   * de procura, salta para o match anterior/seguinte ou entre prompts e
   * blocos de código. Sem conversa, não faz nada.
   */
  navigateVisible(action: Extract<ToWebview, { type: "navigate" }>["action"]): void {
    this.activeController()?.navigate(action)
  }

  /** Uma conversa trocou de sessão/título: avisa o anfitrião (título do painel). */
  notifySessionChanged(controller: ConversationController): void {
    this.onSessionChanged?.(controller)
    if (controller.activeSessionID) this.pruneOldSessions()
  }

  /**
   * Guarda só as `opencodeChat.maxSessions` sessões mais recentes do projeto
   * (5 por omissão; 0 desliga). Por omissão (T57, `sessionRetention:
   * "archive"`) as que ficam além do limite são arquivadas só no cliente —
   * nunca apagadas no servidor; com `"delete"` mantém-se o comportamento
   * antigo de apagar as restantes no servidor. As sessões abertas numa
   * conversa (sidebar ou separador) e as fixadas nunca são retidas.
   * O arquivamento automático por inatividade (`autoArchiveDays`) corre
   * na mesma passagem. Serializada; qualquer falha fica só no log.
   */
  pruneOldSessions(): void {
    const run = async (): Promise<void> => {
      const bridge = this.bridge
      if (!bridge || this.disposed) return
      const keep = maxSessionsSetting()
      // Quick chats (T60): as efémeras saem da lista ANTES do cálculo —
      // não contam para o limite (não são ids protegidos nele) e nunca são
      // retidas/apagadas pela limpeza (a quick chat apaga-as ao fechar).
      const ephemeral = new Set([...this.quickPendingDelete, ...this.allQuickCreated()])
      const open = this.registry
        .ids()
        .map((id) => this.registry.sessionOf(id))
        .filter((sid): sid is string => sid !== undefined)
      // T59: forks de pergunta lateral fora da contagem/retenção normal.
      // T65: sessões de classificador idem (nunca contam nem são retidas).
      const sessions = withoutClassifierSessions(withoutSideQuestionSessions(await bridge.listSessions()))
      if (this.bridge !== bridge || this.disposed) return
      // Metadados de sessões que já não existem no servidor: limpeza (T57).
      const keptMeta = pruneSessionMeta(this.sessionMeta, sessions.map((s) => s.id))
      if (JSON.stringify(keptMeta) !== JSON.stringify(this.sessionMeta)) {
        this.sessionMeta = keptMeta
        void this.context.workspaceState.update(SESSION_META_KEY, keptMeta)
      }
      const organized = excludeIds(mergeSessionMeta(sessions, this.sessionMeta), ephemeral)
      if (keep > 0) {
        if (sessionRetentionSetting() === "delete") {
          // Comportamento antigo (T10): apaga no servidor as que excedem.
          // As fixadas entram na lista via `sessionsToRetain` (nunca retidas).
          for (const sid of sessionsToRetain(organized, keep, open)) {
            // Pode ter sido aberta entretanto: volta a confirmar antes de apagar.
            if (this.bridge !== bridge || this.disposed || this.registry.ownerOf(sid) !== undefined) continue
            try {
              await bridge.deleteSession(sid)
              this.output.appendLine(`[chat] sessão antiga apagada (limite de ${keep}): ${sid}`)
            } catch (err) {
              this.output.appendLine(`[chat] apagar sessão antiga ${sid} falhou: ${errorMessage(err)}`)
            }
          }
        } else {
          // T57 por omissão: arquiva só no cliente, nunca apaga no servidor.
          const toArchive = sessionsToRetain(organized, keep, open)
          if (toArchive.length > 0 && this.bridge === bridge && !this.disposed) {
            for (const sid of toArchive) {
              if (this.registry.ownerOf(sid) !== undefined) continue
              this.sessionMeta = withSessionMeta(this.sessionMeta, sid, { archived: true, pinned: false })
            }
            void this.context.workspaceState.update(SESSION_META_KEY, this.sessionMeta)
            this.output.appendLine(
              `[chat] ${toArchive.length} sessão(ões) antiga(s) arquivada(s) no cliente (limite de ${keep}): ${toArchive.join(", ")}`,
            )
          }
        }
      }
      // Arquivamento automático por inatividade (T57), se ligado.
      const autoDays = autoArchiveDaysSetting()
      if (autoDays > 0 && this.bridge === bridge && !this.disposed) {
        const toAuto = sessionsToAutoArchive(organized, autoDays, open)
        if (toAuto.length > 0) {
          for (const sid of toAuto) {
            if (this.registry.ownerOf(sid) !== undefined) continue
            this.sessionMeta = withSessionMeta(this.sessionMeta, sid, { archived: true, pinned: false })
          }
          void this.context.workspaceState.update(SESSION_META_KEY, this.sessionMeta)
          this.output.appendLine(
            `[chat] ${toAuto.length} sessão(ões) arquivada(s) por inatividade (${autoDays} dia(s)): ${toAuto.join(", ")}`,
          )
        }
      }
    }
    const next = this.pruneChain.then(run, run)
    this.pruneChain = next.catch((err: unknown) => {
      this.output.appendLine(`[chat] limpeza de sessões falhou: ${errorMessage(err)}`)
    })
  }

  /**
   * Uma sessão foi apagada: se outro controlador era o dono, esse ganha
   * uma sessão nova (sem ela ficar a apontar para um id apagado). Apagar a
   * própria sessão é tratado pelo próprio `deleteSession`.
   */
  notifySessionDeleted(sessionID: string, except: ConversationController): void {
    // T69: marks of the deleted session fall with it — written ONCE, here
    // (the deleter calls this; the comment threads drop below, and the
    // notifyCount in there reposts the count to the owning conversation).
    this.forgetReviewedSession(sessionID)
    this.diffComments.dropSession(sessionID)
    const ownerID = this.registry.ownerOf(sessionID)
    if (!ownerID || ownerID === except.id) return
    const owner = this.controllers.get(ownerID)
    if (owner) void owner.replaceDeletedSession()
  }

  /**
   * Drops a deleted session's reviewed marks from `workspaceState` (T69),
   * computed from a fresh read (the state is shared with the worktree
   * runtimes). The single place this write happens.
   */
  forgetReviewedSession(sessionID: string): void {
    const next = reviewedWithoutSession(
      cleanReviewedStore(this.context.workspaceState.get(REVIEWED_KEY)),
      sessionID,
    )
    void this.context.workspaceState.update(REVIEWED_KEY, next)
  }

  /** Guarda o mapa de esforços por modelo no `workspaceState` (T41). */
  persistEffortMap(next: Record<string, string>): void {
    this.effortByModel = next
    void this.context.workspaceState.update(EFFORT_BY_MODEL_KEY, next)
  }

  /** Ids efémeros de quick chats (T60) ainda por apagar, guardados no workspace. */
  quickPendingDelete: string[] = []
  /** Cadeia que serializa os apagamentos pendentes de quick chats. */
  private quickDeleteChain: Promise<void> = Promise.resolve()

  /** Guarda a lista de apagamentos pendentes de quick chats (T60) no workspace. */
  persistQuickPending(next: readonly string[]): void {
    this.quickPendingDelete = cleanPendingDeleteIDs(next)
    void this.context.workspaceState.update(QUICK_CHAT_PENDING_KEY, this.quickPendingDelete)
  }

  /** "Manter" (T60): tira ids dos pendentes de apagamento. */
  removeQuickPending(ids: readonly string[]): void {
    if (ids.length === 0) return
    this.persistQuickPending(removePendingDeleteIDs(this.quickPendingDelete, ids))
  }

  /** Guarda um id como pendente logo ao criar a sessão (T60): sem isto, uma janela fechada perdia-o. */
  addQuickPending(ids: readonly string[]): void {
    if (ids.length === 0) return
    this.persistQuickPending(addPendingDeleteIDs(this.quickPendingDelete, ids))
  }

  /** Ids pendentes de apagamento de quick chats (T60). */
  pendingQuickDeletes(): string[] {
    return [...this.quickPendingDelete]
  }

  /**
   * Apaga as sessões que uma quick chat criou ao fechar (T60): só os ids
   * registados como criados por ela — nunca "a sessão actual" às cegas — e
   * só quando nenhuma conversa os tem abertos agora. Os que não derem para
   * apagar já (sem ligação/servidor em baixo) ficam pendentes no workspace
   * e saem na próxima ligação (`deletePendingQuickSessions` no connect).
   * O abort de uma volta em curso vem antes do apagar.
   */
  deleteQuickChatSessions(
    controller: ConversationController,
    currentSessionID: string | undefined,
    created: readonly string[],
    kept: boolean,
  ): Promise<void> {
    const targets = created.filter((id) =>
      shouldDeleteQuickSession({ createdByQuickChat: new Set(created), sessionID: id, kept }),
    )
    if (targets.length === 0 && !kept) return Promise.resolve()
    if (kept) {
      this.removeQuickPending(targets)
      return Promise.resolve()
    }
    // Mantém os ids já pendentes: a sessão actual só entra se foi criada aqui.
    const pending = addPendingDeleteIDs(this.quickPendingDelete, targets)
    this.persistQuickPending(pending)
    return this.flushQuickPendingDelete()
  }

  /** Sessões criadas por quick chats ainda abertas (T60). */
  allQuickCreated(): string[] {
    const out: string[] = []
    for (const c of this.controllers.values()) {
      if (c.isQuick) out.push(...c.quickCreatedSessionIDs())
    }
    return out
  }

  /** Tira um id do conjunto próprio de qualquer quick chat aberta (T60). */
  unmarkQuickCreatedElsewhere(sessionID: string): void {
    for (const c of this.controllers.values()) {
      if (c.isQuick && c.quickCreatedSessionIDs().includes(sessionID)) {
        c.unmarkQuickCreatedSession(sessionID)
      }
    }
    this.removeQuickPending([sessionID])
  }

  /** Tenta apagar já os pendentes de quick chats que ninguém tem abertos. */
  async flushQuickPendingDelete(): Promise<void> {
    const run = async (): Promise<void> => {
      const bridge = this.bridge
      if (!bridge || this.disposed) return
      // Uma quick chat ainda aberta pode ter mudado de sessão cá dentro e
      // querer voltar: os seus ids não saem enquanto ela viver.
      const openQuick = new Set(this.allQuickCreated())
      const deletable = deletablePendingIDs(this.quickPendingDelete, (id) =>
        openQuick.has(id) ? "quick-open" : this.registry.ownerOf(id),
      )
      for (const sid of deletable) {
        try {
          await bridge.abort(sid).catch(() => undefined)
          await bridge.deleteSession(sid)
          this.output.appendLine(`[chat] sessão efémera da quick chat apagada: ${sid}`)
          this.persistQuickPending(removePendingDeleteIDs(this.quickPendingDelete, [sid]))
        } catch (err) {
          if (isSessionGoneError(err)) {
            this.persistQuickPending(removePendingDeleteIDs(this.quickPendingDelete, [sid]))
            this.output.appendLine(`[chat] sessão efémera ${sid} já não existe no servidor (404): pendente removido`)
          } else {
            this.output.appendLine(`[chat] apagar sessão efémera ${sid} falhou: ${errorMessage(err)}`)
          }
        }
      }
    }
    const next = this.quickDeleteChain.then(run, run)
    this.quickDeleteChain = next.catch((err: unknown) => {
      this.output.appendLine(`[chat] apagar sessões efémeras falhou: ${errorMessage(err)}`)
    })
    await this.quickDeleteChain
  }

  /** Guarda os metadados de organização das sessões (T57) no `workspaceState`. */
  persistSessionMeta(next: Record<string, SessionMeta>): void {
    this.sessionMeta = cleanSessionMeta(next)
    void this.context.workspaceState.update(SESSION_META_KEY, this.sessionMeta)
  }

  /**
   * Aplica uma alteração de organização (T57) a uma sessão: fixar/desfixar,
   * arquivar/desarquivar. Arquivar tira a fixação (uma arquivada não fica
   * nas Fixadas); desfixar/desarquivar só mexe nessa chave. Ids de sessões
   * que já não existem no servidor são limpos na próxima lista.
   */
  setSessionMeta(
    sessionID: string,
    patch: SessionMeta,
  ): Record<string, SessionMeta> {
    const sym = typeof sessionID === "string" ? sessionID.trim() : ""
    if (!sym) return this.sessionMeta
    let nextPatch = patch
    if (patch.archived === true) {
      nextPatch = { ...patch, pinned: false }
    } else if (patch.archived === false) {
      // Desarquivada à mão conta como usada agora: sem isto a limpeza
      // seguinte voltava a arquivá-la.
      nextPatch = { ...patch, restoredAt: Date.now() }
    }
    const next = withSessionMeta(this.sessionMeta, sym, nextPatch)
    this.persistSessionMeta(next)
    return this.sessionMeta
  }

  /** Título de uma sessão no servidor, para os títulos dos separadores. */
  async findSessionTitle(sessionID: string): Promise<string | undefined> {
    const bridge = this.bridge
    if (!bridge) return undefined
    try {
      const sessions = await bridge.listSessions()
      if (this.bridge !== bridge) return undefined
      return sessions.find((s) => s.id === sessionID)?.title
    } catch (err) {
      this.output.appendLine(`[chat] título da sessão falhou: ${errorMessage(err)}`)
      return undefined
    }
  }

  /**
   * Garante ligação e sessão para uma conversa: arranca a bridge partilhada
   * se preciso (uma deduplicada para todas) e atribui a sessão inicial da
   * conversa se ela ainda não tem nenhuma. Falhas de ligação são registadas
   * e mostradas como antes (sem sessão, quem chama lança "Sem ligação…");
   * sem pasta aberta, lança como o `connect` original.
   */
  async ensureConnected(controller: ConversationController): Promise<void> {
    if (controller.isDisposed) return
    if (this.bridge && this.server.running) {
      if (controller.activeSessionID) {
        // Ligação concorrente ainda a ler o catálogo: espera a mesma leitura.
        if (this.catalogPromise) await this.catalogPromise.then(() => undefined, () => undefined)
        return
      }
      await this.loadProviderCatalog()
      await this.assignInitialSession(controller)
      return
    }
    if (this.bridge && !this.server.running) this.disposeBridge()
    await this.connectBridge(controller)
  }

  /** Espera uma ligação em curso, desliga tudo e religa pela conversa principal. */
  async restart(): Promise<void> {
    if (this.connectingBridge) {
      try {
        await this.connectingBridge
      } catch {
        /* ignorado */
      }
    }
    this.disposeBridge()
    await this.server.stop()
    const primary = this.primaryController()
    if (primary) await this.ensureConnected(primary)
  }

  /** Desliga um controlador da runtime (viewport fechada: estado próprio cai). */
  unregister(controller: ConversationController): void {
    this.controllers.delete(controller.id)
    this.registry.unregister(controller.id)
    this.refreshStatusBar()
    void this.editorChanges.refreshAll()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    for (const c of [...this.controllers.values()]) c.dispose()
    this.exitSub.dispose()
    // T67: a runtime de worktree partilha o gestor do editor com a
    // principal — não o desliga (a principal desliga-o no seu dispose).
    if (this.ownsEditorChanges) this.editorChanges.dispose()
    this.termStartSub.dispose()
    this.terminalCloseSub.dispose()
    this.beforeEmitter.dispose()
    this.hookRunner.dispose()
    // T71: the shared controller is NOT disposed with a runtime; each
    // conversation's dispose already stopped a dictation it owned.
    // T69: the shared diff-comments manager is likewise NOT disposed here
    // (it lives in `extension.ts` subscriptions).
    this.bridge?.dispose()
    this.bridge = undefined
  }

  /** Uma ligação nova, deduplicada entre conversas concorrentes. */
  private connectBridge(forController: ConversationController): Promise<void> {
    const pending = this.connectingBridge
    if (pending) {
      return pending.then(async () => {
        if (this.bridge && !forController.activeSessionID && !forController.isDisposed) {
          await this.assignInitialSession(forController)
        }
      })
    }
    this.connectingBridge = this.doConnect(forController).finally(() => {
      this.connectingBridge = undefined
    })
    return this.connectingBridge
  }

  private async doConnect(forController: ConversationController): Promise<void> {
    // T67: numa runtime de worktree o projecto é a raiz da worktree
    // (o seu servidor dedicado arranca lá); na principal é a primeira
    // pasta do workspace, como sempre.
    const folder = vscode.workspace.workspaceFolders?.[0]
    const cwd = this.worktreeRoot ?? folder?.uri.fsPath
    if (!cwd) throw new Error("Abre uma pasta primeiro.")
    const gen = ++this.generation
    let created: IOpencodeBridge | undefined
    try {
      for (const c of this.controllers.values()) {
        c.sendToWebview({ type: "status", state: "starting" })
      }
      this.primaryController()?.setServerActivity("starting")
      const { baseUrl, password } = await this.server.start(cwd)
      if (gen !== this.generation || this.disposed) return
      created = this.makeBridge(baseUrl, password, cwd)
      created.subscribe((ev) => {
        if (this.bridge === created) this.dispatchBridgeEvent(ev)
      })
      this.bridge = created
      // Quick chats (T60): apagamentos pendentes de sessões efémeras saem já
      // na primeira ligação; os abertos noutra conversa ficam para depois.
      void this.flushQuickPendingDelete()
      // T59: limpeza de forks de pergunta lateral esquecidos (crash/force-quit
      // sem dispose): primeira ligação apaga os títulos com o marcador.
      // Os forks vivos das conversas desta janela ficam (reconexão).
      const liveForks = new Set(
        [...this.controllers.values()].map((c) => c.sideQuestions.forkSessionID).filter((id): id is string => !!id),
      )
      void cleanupSideQuestionSessions(created, (m) => this.output.appendLine(m), liveForks)
      // T65: limpeza de sessões do classificador esquecidas (crash a meio):
      // as vivas ficam (estão no conjunto do módulo), as outras apagam-se.
      void cleanupClassifierSessions(created, (m) => this.output.appendLine(m))
      // Modelos dos providers + limites (T26/T15): uma leitura por ligação,
      // já no arranque, para o primeiro `init` trazer a lista real.
      await this.loadProviderCatalog()
      if (gen !== this.generation || this.bridge !== created || this.disposed) return
      // T73: alias data in the background — never awaited on connect.
      void this.refreshAliases()
      for (const c of this.controllers.values()) {
        void c.postSlashCommands()
        // Agentes da pílula (T52): a mesma leitura por ligação, em fundo.
        void c.postAgentsList()
      }
      await this.assignInitialSession(forController)
    } catch (err) {
      if (gen !== this.generation) {
        created?.dispose()
        return
      }
      created?.dispose()
      this.disposeBridge()
      this.primaryController()?.setServerActivity("error")
      this.output.appendLine(`[chat] falha ao ligar: ${errorMessage(err)}`)
      for (const c of this.controllers.values()) {
        c.sendToWebview({ type: "status", state: "error", message: errorMessage(err) })
      }
    }
  }

  /**
   * Atribui a sessão inicial de uma conversa, uma de cada vez (T42): a
   * desejada (guardada da sidebar, ou a do separador restaurado/movido)
   * validada no servidor com `switchSession`, senão uma nova. Se a desejada
   * já for de outra conversa viva, esta ganha uma nova em vez de disputar.
   */
  private assignInitialSession(controller: ConversationController): Promise<void> {
    const run = async (): Promise<void> => {
      const bridge = this.bridge
      if (!bridge || controller.isDisposed || controller.activeSessionID) return
      const desired = controller.desiredInitialSession()
      if (desired) {
        const ownerID = this.registry.ownerOf(desired)
        if (ownerID === undefined || ownerID === controller.id) {
          try {
            const summary = await bridge.switchSession(desired)
            if (this.bridge !== bridge || controller.isDisposed) return
            const adopted = await controller.adoptSession(bridge, desired, true, summary.title)
            if (adopted) return
            this.output.appendLine(
              `[chat] sessão ${desired} já é de outra conversa; a criar uma nova para ${controller.id}`,
            )
          } catch (err) {
            this.output.appendLine(
              `[chat] sessão anterior indisponível (${errorMessage(err)}), a criar uma nova`,
            )
          }
        } else {
          this.output.appendLine(
            `[chat] sessão ${desired} já aberta em ${ownerID}; a criar uma nova para ${controller.id}`,
          )
        }
      }
      if (this.bridge !== bridge || controller.isDisposed || controller.activeSessionID) return
      const sid = await bridge.createSession()
      if (this.bridge !== bridge || controller.isDisposed) {
        if (controller.quickEphemeral) await bridge.deleteSession(sid).catch(() => undefined)
        return
      }
      await controller.adoptSession(bridge, sid, false, undefined, "created")
    }
    const next = this.assignChain.then(run, run)
    this.assignChain = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  /**
   * Providers reduzidos a `{id, baseURL}` da ligação actual (T61): só o
   * `options.baseURL` do provider interessa às sugestões inline; sem
   * ligação devolve `[]` e nada é pedido ao servidor só para isto. A
   * resposta crua nunca sai da bridge (pode trazer um `apiKey`).
   */
  async providerSummaries(): Promise<Array<{ id: string; baseURL?: string }>> {
    const bridge = this.bridge
    if (!bridge?.providerSummaries) return []
    try {
      return await bridge.providerSummaries()
    } catch {
      return []
    }
  }

  // ----- T73: proxy alias data (picker + pill + status bar) -----

  /** Known alias data of the current bridge, per provider (T73). */
  aliasesByProvider(): Map<string, ProviderAliases> {
    return new Map(this.aliasData)
  }

  /** Real model behind one alias modelID, when known (T73 status bar/pill). */
  aliasBehindFor(modelID: string): string | undefined {
    const slash = modelID.indexOf("/")
    if (slash <= 0) return undefined
    const data = this.aliasData.get(modelID.slice(0, slash))
    const entry = data?.entries.find((e) => e.name === modelID.slice(slash + 1))
    return entry?.model ?? undefined
  }

  /** Webview alias message projected onto a model list (T73). */
  aliasesMessageFor(models: readonly ModelOption[]): {
    type: "modelAliases"
    aliases: { modelID: string; model: string | null; detail: string }[]
  } {
    const listed = new Set(models.map((m) => m.modelID))
    const aliases: { modelID: string; model: string | null; detail: string }[] = []
    for (const [providerID, data] of this.aliasData) {
      for (const entry of data.entries) {
        const modelID = `${providerID}/${entry.name}`
        if (!listed.has(modelID)) continue
        aliases.push({ modelID, model: entry.model, detail: aliasDetail(entry) })
      }
    }
    return { type: "modelAliases", aliases }
  }

  /**
   * Refresh the alias data in the background (T73): shares one request in
   * flight, uses a 10 s cache, and drops an answer that arrives after the
   * bridge changed. A provider that stops answering loses its aliases.
   * When the data changes, every controller is told (webview message +
   * status bar repaint). Never awaited by any send path.
   */
  refreshAliases(): Promise<Map<string, ProviderAliases>> {
    const bridge = this.bridge
    if (!bridge?.modelAliases) return Promise.resolve(new Map(this.aliasData))
    const now = Date.now()
    if (this.aliasesInFlight) return this.aliasesInFlight.then(() => new Map(this.aliasData))
    if (now - this.aliasesFetchedAt < 10_000 && this.aliasesFetchedAt > 0) {
      return Promise.resolve(new Map(this.aliasData))
    }
    const fetchAliases = bridge.modelAliases!
    const run = (async (): Promise<void> => {
      let fresh: Array<{ providerID: string; aliases: ProviderAliases }>
      try {
        fresh = await fetchAliases.call(bridge)
      } catch {
        fresh = []
      }
      // Late answer after a bridge change: drop it.
      if (this.bridge !== bridge) return
      this.aliasesFetchedAt = Date.now()
      const next = new Map<string, ProviderAliases>()
      for (const item of fresh) next.set(item.providerID, item.aliases)
      const changed = aliasDataChanged(this.aliasData, next)
      this.aliasData = next
      if (changed) {
        for (const c of this.controllers.values()) c.onAliasesChanged()
      }
    })()
    const tracked = run.finally(() => {
      // Clear only our own request: disposeBridge may have dropped us and a
      // new connection may already have started its own refresh.
      if (this.aliasesInFlight === tracked) this.aliasesInFlight = undefined
    })
    this.aliasesInFlight = tracked
    return tracked.then(() => new Map(this.aliasData))
  }

  /**
   * Modelo activo da conversa principal (T61): o fallback de baseURL das
   * sugestões sai do provider deste modelo. `undefined` enquanto nenhuma
   * conversa escolheu um modelo nesta execução.
   */
  activeModelID(): string | undefined {
    return this.primaryController()?.statusSnapshot().modelID
  }

  /**
   * Lê (uma vez por ligação) o catálogo de `config.providers` para todas as
   * conversas. Ao chegar: guarda-o e avisa cada controlador (modelos, falta
   * de configurados, esforço do activo). Falha vale por catálogo vazio.
   */
  loadProviderCatalog(): Promise<ProviderCatalog> {
    if (this.catalog) return Promise.resolve(this.catalog)
    const bridge = this.bridge
    if (!bridge) return Promise.resolve({ models: [], contextLimits: {} })
    if (!this.catalogPromise) {
      this.catalogPromise = bridge
        .providerCatalog()
        .then(
          (catalog) => {
            if (this.bridge === bridge) {
              this.catalog = catalog
              for (const c of this.controllers.values()) c.onCatalogLoaded()
            }
            return catalog
          },
          (err: unknown) => {
            this.output.appendLine(`[chat] modelos/limites do servidor falharam: ${errorMessage(err)}`)
            const empty: ProviderCatalog = { models: [], contextLimits: {} }
            if (this.bridge === bridge) this.catalog = empty
            return empty
          },
        )
        .finally(() => {
          this.catalogPromise = undefined
        })
    }
    return this.catalogPromise
  }

  /**
   * Derruba a ligação partilhada: a bridge cai, o catálogo cai com ela e
   * cada conversa perde a sessão em memória (`onBridgeLost`). Não toca nas
   * sessões do servidor nem nos separadores abertos.
   */
  disposeBridge(): void {
    this.generation++
    this.bridge?.dispose()
    this.bridge = undefined
    this.catalog = undefined
    this.catalogPromise = undefined
    // T73: alias data of the previous connection goes with the bridge. The
    // controllers are told, so the pill/tooltip do not keep the old model
    // while (or if) the reconnection fails.
    const hadAliases = this.aliasData.size > 0
    this.aliasData = new Map()
    this.aliasesFetchedAt = 0
    this.aliasesInFlight = undefined
    if (hadAliases) {
      for (const c of [...this.controllers.values()]) c.onAliasesChanged()
    }
    for (const c of [...this.controllers.values()]) c.onBridgeLost()
  }

  /**
   * Encaminha um evento da bridge (T42): `connected`/`disconnected` vão a
   * todas (são da ligação, não de uma sessão); os outros só aos donos da
   * sessão do evento, pela regra pura de `routeEvent`.
   */
  private dispatchBridgeEvent(ev: BridgeEvent): void {
    // T65: eventos da sessão temporária do classificador são consumidos
    // aqui (as permissões dela são recusadas, nunca aprovadas nem mostradas).
    if (
      consumeClassifierEvent(ev, () => this.bridge, (m) => this.output.appendLine(m))
    ) {
      return
    }
    // T59: eventos do fork de uma pergunta lateral vão só ao cartão dela —
    // nunca ao transcript, à fila, ao diff inline nem às permissões da
    // conversa principal.
    for (const c of this.controllers.values()) {
      if (c.sideQuestions.onEvent(ev)) return
    }
    // T68: pedidos da sessão temporária da captura recusam-se sem cartão
    // (o dono trata disso antes de qualquer encaminhamento).
    for (const c of this.controllers.values()) {
      if (c.onScreenshotEvent(ev)) return
    }
    if (ev.kind === "disconnected" || ev.kind === "connected") {
      for (const c of this.controllers.values()) c.onEvent(ev)
      return
    }
    // Sessão temporária (T60): ninguém vê o pedido e a espera duraria 180 s —
    // rejeita já para a volta continuar ou terminar.
    if (ev.kind === "permission" && this.tempSessionIDs.has(ev.request.sessionID)) {
      void this.bridge?.replyPermission(ev.request.sessionID, ev.request.id, "reject").catch(() => undefined)
      return
    }
    if (ev.kind === "question" && this.tempSessionIDs.has(ev.request.sessionID)) {
      void this.bridge?.rejectQuestion?.(ev.request.id).catch(() => undefined)
      return
    }
    if (ev.kind === "permission" && ev.request.sessionID && this.registry.ownerOf(ev.request.sessionID) === undefined) {
      // Sessão sem dono: normalmente um subagente. Sobe até à conversa dona.
      void this.routeSubagentPermission(ev.request)
      return
    }
    if (ev.kind === "question" && this.registry.ownerOf(ev.request.sessionID) === undefined) {
      this.routeQuestion(ev.request)
      return
    }
    const snapshots = [...this.controllers.values()].map((c) => ({
      id: c.id,
      sessionID: c.activeSessionID,
      busy: c.isBusy,
      pendingPermissionIDs: c.pendingPermissionIDs(),
      pendingQuestionIDs: c.pendingQuestionIDs(),
    }))
    for (const id of routeEvent(ev, snapshots)) {
      this.controllers.get(id)?.onEvent(ev)
    }
  }

  /**
   * Pedido de permissão de uma sessão que nenhuma conversa possui (um
   * subagente, sessão filha de uma tool `task`): sobe pelo `parentID`
   * (`session.get`, guardado em `ancestry`) até uma sessão com dono e entrega
   * o pedido a essa conversa. Sem dono em toda a cadeia, fica só no log —
   * como antes, mas agora com aviso.
   */
  private async routeSubagentPermission(request: PermissionRequest): Promise<void> {
    try {
      const found = await this.findAncestorOwner(request.sessionID)
      if (found === "lost") return
      if (found) {
        found.owner.onSubagentPermission(found.title ? { ...request, subagent: found.title } : request)
        return
      }
      this.output.appendLine(
        `[chat] pedido de permissão ${request.id} da sessão ${request.sessionID} sem conversa dona: ignorado`,
      )
    } catch (err) {
      this.output.appendLine(`[chat] encaminhar permissão do subagente falhou: ${errorMessage(err)}`)
    }
  }

  /**
   * Pergunta da tool `question` de uma sessão: vai à conversa dona dela ou,
   * sendo de um subagente, à conversa dona do antepassado (como as
   * permissões). Sem dono em toda a cadeia, fica só no log.
   */
  routeQuestion(request: QuestionRequest): void {
    const directID = this.registry.ownerOf(request.sessionID)
    if (directID !== undefined) {
      this.controllers.get(directID)?.onSubagentQuestion(request)
      return
    }
    void (async () => {
      try {
        const found = await this.findAncestorOwner(request.sessionID)
        if (found === "lost") return
        if (found) {
          found.owner.onSubagentQuestion(found.title ? { ...request, subagent: found.title } : request)
          return
        }
        this.output.appendLine(`[chat] pergunta ${request.id} da sessão ${request.sessionID} sem conversa dona: ignorada`)
      } catch (err) {
        this.output.appendLine(`[chat] encaminhar pergunta do subagente falhou: ${errorMessage(err)}`)
      }
    })()
  }

  /**
   * Sobe pelo `parentID` (`session.get`, guardado em `ancestry`) desde uma
   * sessão sem dono até à primeira com conversa dona. Devolve essa conversa
   * e o título da sessão de partida (o nome do subagente), `undefined` sem
   * dono em toda a cadeia, ou `"lost"` se a ligação caiu a meio.
   */
  private async findAncestorOwner(
    child: string,
  ): Promise<{ owner: ConversationController; title: string } | undefined | "lost"> {
    const bridge = this.bridge
    if (!bridge) return "lost"
    let title = ""
    let current = child
    for (let depth = 0; depth < 8; depth++) {
      let parent = this.ancestry.parent(current)
      if (parent === undefined) {
        const info = await bridge.sessionParent(current)
        if (this.bridge !== bridge) return "lost"
        if (current === child) title = info.title
        if (!info.parentID) return undefined
        this.ancestry.link(current, info.parentID)
        parent = info.parentID
      }
      const ownerID = this.registry.ownerOf(parent)
      const owner = ownerID !== undefined ? this.controllers.get(ownerID) : undefined
      if (owner) return { owner, title }
      current = parent
    }
    return undefined
  }

  /**
   * Documentos virtuais (T20/T24) servidos por todas as conversas em
   * conjunto: cada esquema procura primeiro o controlador dono do ficheiro
   * (working set, metadata ou proposta do "Aplicar") e só então responde.
   */
  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const file = new URLSearchParams(uri.query).get("file") ?? ""
    if (uri.scheme === "opencode-apply") {
      for (const c of this.controllers.values()) {
        const proposed = c.proposedContentFor(file)
        if (proposed !== undefined) return proposed
      }
      return ""
    }
    if (uri.scheme !== "opencode-before" && uri.scheme !== "opencode-patch") return ""
    let owner: ConversationController | undefined
    let change: FileChange | undefined
    for (const c of this.controllers.values()) {
      const found = c.documentChangeFor(file)
      if (found) {
        owner = c
        change = found
        break
      }
    }
    if (!owner || !change) return ""
    if (uri.scheme === "opencode-patch") return change.patches.join("\n")
    const cached = owner.cachedBeforeFor(change)
    if (cached.hit) return cached.before ?? change.patches.join("\n")
    if (change.patches.length === 0) return change.before
    const before = await owner.resolveBeforeFor(change)
    return before ?? change.patches.join("\n")
  }
}
