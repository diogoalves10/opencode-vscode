/**
 * Inline ghost-text completions (T61): an `InlineCompletionItemProvider`
 * over an OpenAI-compatible endpoint, plus the API-key command, the
 * consent prompt for server-provided endpoints, the status-bar toggle and
 * the per-language toggle.
 *
 * Security invariants (the reason this file is shaped as it is):
 * - the API key lives only in `context.secrets`, under a name containing
 *   the endpoint ORIGIN, and is sent only to that origin;
 * - a repository cannot redirect the key or the code: `.baseURL`,
 *   `.enabled`, `.nextEdit` and `.model` are `machine`-scoped settings,
 *   and a server-config baseURL needs a one-time user consent per origin
 *   (remembered in `globalState`) before the first request;
 * - only `file:` documents inside a workspace folder (real-path checked),
 *   never sensitive files, never in an untrusted workspace — one guard,
 *   {@link CompletionsFeature.canSuggestFor}, shared by ghost text, next
 *   edit and every neighbour file;
 * - prompts carry workspace-relative paths only, never absolute ones;
 * - logs carry only status, duration and origin — never prompt text.
 *
 * The fallback baseURL comes from the running server's providers reduced
 * to `{id, baseURL}` through the bridge (`providerSummaries`): the raw
 * payload (which can hold an apiKey) never leaves the bridge. The server
 * is never started just for this; without a connection there is simply
 * no fallback.
 */
import * as vscode from "vscode"
import {
  CompletionCache,
  FailureTracker,
  buildCompletionPrompt,
  cleanCompletion,
  clipWindows,
  completionCacheKey,
  completionsStatusText,
  formatNeighbours,
  isSensitiveFileName,
  joinChatCompletionsUrl,
  parseCompletionUrl,
  providerBaseURL,
  secretKeyForOrigin,
  shouldAutoRequest,
  typedAheadRemainder,
  urlOrigin,
  type ProviderSummary,
} from "./core/completions"
import { CompletionsHttpError, requestCompletion } from "./core/completionsClient"
import { isInsideFolders } from "./core/paths"
import { relativePath } from "./context"
import { realPathResolver } from "./fsPaths"
import { NextEditManager } from "./nextEdit"

export interface CompletionsDeps {
  /**
   * Providers of the running server reduced to `{id, baseURL}` (never the
   * raw payload). Used only for the baseURL fallback.
   */
  providerSummaries: () => Promise<readonly ProviderSummary[]> | undefined
  /** The chat's active model id ("provider/model"), for the fallback. */
  activeModelID: () => string | undefined
  log?: (line: string) => void
}

/** `globalState` key: origin -> granted (`true`) or refused (`false`). */
const CONSENT_KEY = "opencodeChat.completionsConsent"

export class CompletionsFeature implements vscode.Disposable, vscode.InlineCompletionItemProvider {
  private readonly disposables: vscode.Disposable[] = []
  private readonly cache = new CompletionCache(100)
  private readonly failures = new FailureTracker()
  private readonly statusBar: vscode.StatusBarItem
  private nextEdit: NextEditManager | undefined

  private config: vscode.WorkspaceConfiguration
  private featureUsed = false
  private hintedNoModel = false
  private authNotifiedFor = ""
  /** Consent prompts in flight, one shared promise per origin (spec 3). */
  private readonly consentPending = new Map<string, Promise<boolean>>()
  /** Origins whose prompt was dismissed this session (explicit refusals are persisted). */
  private readonly consentRefusedThisSession = new Set<string>()
  /** When the failure pause ends: refresh the status bar with a timer. */
  private pauseTimer: ReturnType<typeof setTimeout> | undefined
  /** Last suggestion offered (typed-ahead reuse, spec i). */
  private lastSuggestion:
    | { text: string; docKey: string; version: number; prefix: string; suffix: string }
    | undefined

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly deps: CompletionsDeps,
  ) {
    this.config = vscode.workspace.getConfiguration("opencodeChat.completions")
    this.featureUsed = ctx.globalState.get<boolean>("opencodeChat.completionsUsed", false)
    this.statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90)

    this.disposables.push(
      vscode.languages.registerInlineCompletionItemProvider(
        { scheme: "file" },
        this,
      ),
      vscode.commands.registerCommand("opencodeChat.setCompletionsKey", () => this.setKey()),
      vscode.commands.registerCommand("opencodeChat.toggleCompletions", () => this.toggleEnabled()),
      vscode.commands.registerCommand(
        "opencodeChat.toggleCompletionsLanguage",
        () => this.toggleLanguage(),
      ),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration("opencodeChat.completions")) {
          this.config = vscode.workspace.getConfiguration("opencodeChat.completions")
          if (!this.isEnabled) this.nextEdit?.clear()
          this.refreshStatusBar()
        }
      }),
    )

    // Next edit, wired to the same transport (spec l). The manager asks
    // `canSuggestFor` (via the callback) before reading any document, and
    // the transport applies the `.enabled` + `.nextEdit` rule.
    this.nextEdit = new NextEditManager(ctx, {
      canSuggest: (document) => this.canSuggestFor(document),
      requestNextEdit: async (prompt, signal) => {
        const text = await this.send(prompt.system, prompt.user, {
          signal,
          nextEdit: true,
        })
        return text ?? ""
      },
    })
    this.disposables.push(this.nextEdit)

    this.refreshStatusBar()
  }

  // ----- settings -----

  private get isEnabled(): boolean {
    return this.config.get<boolean>("enabled", false)
  }
  private get modelSetting(): string {
    return (this.config.get<string>("model", "") ?? "").trim()
  }
  private get debounceMs(): number {
    const v = this.config.get<number>("debounceMs", 250)
    return typeof v === "number" && v >= 0 ? v : 250
  }
  private get maxTokens(): number {
    const v = this.config.get<number>("maxTokens", 128)
    return typeof v === "number" && v > 0 ? Math.floor(v) : 128
  }
  private get markdownAllowed(): boolean {
    return this.config.get<boolean>("markdown", false)
  }
  private get nextEditEnabledSetting(): boolean {
    return this.config.get<boolean>("nextEdit", false)
  }
  private disabledLanguages(): string[] {
    const v = this.config.get<unknown>("disabledLanguages", [])
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
  }

  /**
   * THE document guard (spec 1): one function for ghost text, next edit
   * and every neighbour file. A document may be sent only when enabled,
   * in a trusted workspace, `file:` scheme, inside a workspace folder
   * (real-path checked), not a sensitive file, not `plaintext`, not
   * `markdown` (unless the `.markdown` setting is on) and not in
   * `disabledLanguages`.
   */
  canSuggestFor(document: vscode.TextDocument): boolean {
    if (!this.isEnabled) return false
    if (!vscode.workspace.isTrusted) return false
    if (document.uri.scheme !== "file") return false
    if (isSensitiveFileName(document.uri.fsPath)) return false
    if (!this.inWorkspace(document)) return false
    if (document.languageId === "plaintext") return false
    if (document.languageId === "markdown" && !this.markdownAllowed) return false
    if (this.disabledLanguages().includes(document.languageId)) return false
    return true
  }

  private markUsed(): void {
    if (!this.featureUsed) {
      this.featureUsed = true
      void this.ctx.globalState.update("opencodeChat.completionsUsed", true)
    }
    this.refreshStatusBar()
  }

  refreshStatusBar(): void {
    const show = this.isEnabled || this.featureUsed
    this.statusBar.text = completionsStatusText(this.isEnabled, this.failuresPaused)
    this.statusBar.tooltip = this.failuresPaused
      ? `Sugestões pausadas até ${new Date(this.failures.pausedUntilMs).toLocaleTimeString("pt-PT")} (falhas repetidas).`
      : "Sugestões de código do OpenCode. Clique para ligar/desligar."
    this.statusBar.command = "opencodeChat.toggleCompletions"
    if (show) this.statusBar.show()
    else this.statusBar.hide()
  }

  private get failuresPaused(): boolean {
    return this.failures.isPaused(Date.now())
  }

  /** Arm the timer that refreshes the status bar when the pause ends (spec 16); cleared in dispose. */
  private armPauseTimer(): void {
    if (this.pauseTimer) clearTimeout(this.pauseTimer)
    this.pauseTimer = undefined
    const remaining = this.failures.pausedUntilMs - Date.now()
    if (remaining > 0) {
      this.pauseTimer = setTimeout(() => {
        this.pauseTimer = undefined
        this.refreshStatusBar()
      }, remaining)
    }
  }

  /** Reset the failure pause and the auth notification memory (spec 16). */
  private resetFailureState(): void {
    this.failures.recordSuccess()
    this.authNotifiedFor = ""
    if (this.pauseTimer) {
      clearTimeout(this.pauseTimer)
      this.pauseTimer = undefined
    }
    this.refreshStatusBar()
  }

  // ----- endpoint resolution (setting, else server provider, else off) -----

  /**
   * Resolve the endpoint URL. The setting wins; otherwise the active
   * model's provider baseURL from the running server. When the server
   * supplies it, consent is asked once per origin (spec b) and remembered
   * in `globalState`. One shared pending promise per origin: concurrent
   * requests wait on the same prompt instead of opening several. A
   * refusal ("Não permitir") is stored in globalState; a dismissed
   * notification counts as a refusal for this session. Toggling
   * completions on and `setCompletionsKey` for that origin may ask again.
   */
  private async resolveEndpoint(): Promise<{ endpoint: string; origin: string } | undefined> {
    const resolved = await this.resolveEndpointWithoutConsent()
    if (!resolved) return undefined
    if (resolved.fromServer && !(await this.ensureConsent(resolved.origin))) return undefined
    return resolved
  }

  private storedConsent(): Record<string, boolean> {
    return this.ctx.globalState.get<Record<string, boolean>>(CONSENT_KEY, {})
  }

  private async storeConsent(origin: string, allow: boolean): Promise<void> {
    await this.ctx.globalState.update(CONSENT_KEY, { ...this.storedConsent(), [origin]: allow })
  }

  /**
   * Ask for (shared) consent for one origin. The answer, granted or
   * refused, is persisted; a dismissed notification (no answer) refuses
   * only for the rest of this session.
   */
  private ensureConsent(origin: string): Promise<boolean> {
    const stored = this.storedConsent()[origin]
    if (typeof stored === "boolean") return Promise.resolve(stored)
    if (this.consentRefusedThisSession.has(origin)) return Promise.resolve(false)
    const pending = this.consentPending.get(origin)
    if (pending) return pending
    const ask = (async (): Promise<boolean> => {
      try {
        const answer = await vscode.window.showInformationMessage(
          `As sugestões vão enviar código do editor para ${origin}. Permitir?`,
          "Permitir",
          "Não permitir",
        )
        if (answer === undefined) {
          this.consentRefusedThisSession.add(origin)
          return false
        }
        const allow = answer === "Permitir"
        await this.storeConsent(origin, allow)
        return allow
      } finally {
        this.consentPending.delete(origin)
      }
    })()
    this.consentPending.set(origin, ask)
    return ask
  }

  /**
   * Forget refusals so consent may be asked again: one origin (setKey) or
   * all of them (toggle on). Granted consent is kept.
   */
  private async forgetRefusals(origin?: string): Promise<void> {
    if (origin === undefined) this.consentRefusedThisSession.clear()
    else this.consentRefusedThisSession.delete(origin)
    const kept = Object.fromEntries(
      Object.entries(this.storedConsent()).filter(
        ([o, allow]) => allow || (origin !== undefined && o !== origin),
      ),
    )
    await this.ctx.globalState.update(CONSENT_KEY, kept)
  }

  private async apiKeyFor(origin: string): Promise<string | undefined> {
    const key = await this.ctx.secrets.get(secretKeyForOrigin(origin))
    return key && key.trim() ? key : undefined
  }

  // ----- transport (shared by ghost text and next edit) -----

  /**
   * One chat-completions call. Returns the reply text, or undefined on any
   * failure (the caller cleans/validates it). Logs carry only status,
   * duration and origin. The model setting is checked BEFORE the endpoint
   * and consent, so a missing model yields only the hint (spec 9).
   * Next-edit calls require `.enabled` AND `.nextEdit`.
   */
  async send(
    system: string,
    user: string,
    opts?: { signal?: AbortSignal; nextEdit?: boolean },
  ): Promise<string | undefined> {
    if (opts?.nextEdit && !(this.isEnabled && this.nextEditEnabledSetting)) return undefined
    if (!this.modelSetting) {
      this.hintNoModelOnce()
      return undefined
    }
    if (this.failuresPaused) {
      this.refreshStatusBar()
      return undefined
    }
    const resolved = await this.resolveEndpoint()
    if (!resolved) return undefined
    const model = this.modelSetting
    const apiKey = await this.apiKeyFor(resolved.origin)
    const started = Date.now()
    try {
      const res = await requestCompletion(
        { baseURL: resolved.endpoint, apiKey, keyOrigin: resolved.origin },
        {
          model,
          system,
          user,
          maxTokens: opts?.nextEdit ? Math.max(this.maxTokens, 512) : this.maxTokens,
        },
        opts?.signal,
      )
      this.failures.recordSuccess()
      this.refreshStatusBar()
      this.deps.log?.(`[sugestões] ${res.status} ${res.durationMs}ms ${res.origin}`)
      return res.text
    } catch (err) {
      const httpErr = err instanceof CompletionsHttpError ? err : undefined
      const status = httpErr?.status
      this.deps.log?.(
        `[sugestões] falha ${status ?? httpErr?.kind ?? "-"} ${Date.now() - started}ms ${resolved.origin}`,
      )
      if (status === 401 || status === 403) {
        this.notifyAuthFailure(resolved.origin)
      }
      if (httpErr?.kind === "cancelled") {
        return undefined // user/agent cancellation: not a failure (spec i)
      }
      this.failures.recordFailure(Date.now())
      if (this.failuresPaused) this.armPauseTimer()
      this.refreshStatusBar()
      return undefined
    }
  }

  private hintNoModelOnce(): void {
    if (this.hintedNoModel) return
    this.hintedNoModel = true
    void vscode.window.showInformationMessage(
      "Sugestões ligadas, mas opencodeChat.completions.model está vazio: define um modelo rápido.",
    )
  }

  private notifyAuthFailure(origin: string): void {
    if (this.authNotifiedFor === origin) return
    this.authNotifiedFor = origin
    void vscode.window
      .showErrorMessage(
        `A chave das sugestões para ${origin} foi recusada.`,
        "Definir chave",
      )
      .then((choice) => {
        if (choice === "Definir chave") void this.setKey()
      })
  }

  // ----- key command (spec a/b) -----

  /**
   * Store (or delete) the API key for the endpoint origin. Storing a key
   * needs NO consent — consent gates sending code, not holding a key; but
   * it clears the refusal for that origin so consent may be asked again,
   * and resets the failure pause/auth memory (spec 3/16).
   */
  async setKey(): Promise<void> {
    const resolved = await this.resolveEndpointWithoutConsent()
    const origin = resolved?.origin ?? urlOrigin((this.config.get<string>("baseURL", "") ?? "").trim())
    if (!origin) {
      void vscode.window.showInformationMessage(
        "Define opencodeChat.completions.baseURL (ou liga o servidor OpenCode) antes de guardar a chave.",
      )
      return
    }
    const value = await vscode.window.showInputBox({
      prompt: `Chave das sugestões para ${origin}`,
      password: true,
      placeHolder: "Chave do endpoint (vazia apaga a guardada)",
      ignoreFocusOut: true,
    })
    // (storing below needs no consent; resolved above without asking)
    if (value === undefined) return // cancel changes nothing (spec a)
    if (value.trim() === "") {
      const confirm = await vscode.window.showWarningMessage(
        `Apagar a chave guardada para ${origin}?`,
        { modal: true },
        "Apagar",
      )
      if (confirm !== "Apagar") return
      await this.ctx.secrets.delete(secretKeyForOrigin(origin))
      this.resetFailureState()
      void vscode.window.showInformationMessage("Chave das sugestões apagada.")
      return
    }
    await this.ctx.secrets.store(secretKeyForOrigin(origin), value.trim())
    this.resetFailureState()
    await this.forgetRefusals(origin)
    void vscode.window.showInformationMessage("Chave das sugestões guardada.")
  }

  /** Endpoint resolution alone: storing a key needs no consent. */
  private async resolveEndpointWithoutConsent(): Promise<
    { endpoint: string; origin: string; fromServer: boolean } | undefined
  > {
    const setting = (this.config.get<string>("baseURL", "") ?? "").trim()
    let raw = setting
    let fromServer = false
    if (!raw) {
      const modelID = this.deps.activeModelID()
      if (modelID) {
        try {
          const summaries = await this.deps.providerSummaries()
          raw = summaries ? (providerBaseURL(summaries, modelID) ?? "") : ""
          fromServer = raw !== ""
        } catch {
          raw = ""
        }
      }
    }
    if (!raw) return undefined
    const endpoint = joinChatCompletionsUrl(raw)
    if (!endpoint || !parseCompletionUrl(endpoint)) return undefined
    const origin = urlOrigin(endpoint)
    if (!origin) return undefined
    return { endpoint, origin, fromServer }
  }

  // ----- toggles (spec p) -----

  async toggleEnabled(): Promise<void> {
    const next = !this.isEnabled
    await vscode.workspace
      .getConfiguration("opencodeChat.completions")
      .update("enabled", next, vscode.ConfigurationTarget.Global)
    if (next) {
      // Switching on may ask consent again and retries from a clean slate.
      await this.forgetRefusals()
      this.resetFailureState()
    }
    this.markUsed()
    this.refreshStatusBar()
    void vscode.window.showInformationMessage(
      next ? "Sugestões de código ligadas." : "Sugestões de código desligadas.",
    )
  }

  async toggleLanguage(): Promise<void> {
    const editor = vscode.window.activeTextEditor
    if (!editor) {
      void vscode.window.showInformationMessage("Abre um ficheiro no editor primeiro.")
      return
    }
    const lang = editor.document.languageId
    const disabled = this.disabledLanguages()
    const next = disabled.includes(lang)
      ? disabled.filter((l) => l !== lang)
      : [...disabled, lang]
    await vscode.workspace
      .getConfiguration("opencodeChat.completions")
      .update("disabledLanguages", next, vscode.ConfigurationTarget.Global)
    this.markUsed()
    void vscode.window.showInformationMessage(
      next.includes(lang)
        ? `Sugestões desligadas para ${lang}.`
        : `Sugestões ligadas para ${lang}.`,
    )
  }

  // ----- inline completion provider (spec h/i/j/k) -----

  async provideInlineCompletionItems(
    document: vscode.TextDocument,
    position: vscode.Position,
    context: vscode.InlineCompletionContext,
    token: vscode.CancellationToken,
  ): Promise<vscode.InlineCompletionItem[] | vscode.InlineCompletionList | undefined> {
    if (!this.canSuggestFor(document)) return undefined
    if (this.failuresPaused) return undefined

    // A selected suggest-widget item that the text does not extend wins.
    if (context.selectedCompletionInfo) return undefined

    const lineText = document.lineAt(position.line).text
    const rightOfCursor = lineText.slice(position.character)
    const automatic = context.triggerKind === vscode.InlineCompletionTriggerKind.Automatic
    if (automatic && !shouldAutoRequest(rightOfCursor)) return undefined

    if (!document.getText(new vscode.Range(0, 0, position.line, position.character)).trim()) {
      return undefined // nothing typed yet: no bare requests at file start
    }

    // Typed-ahead reuse BEFORE the debounce and the endpoint resolution,
    // so there is no flicker: the user typed matching characters since
    // the last suggestion, and the text after the cursor is unchanged.
    const versionAtEntry = document.version
    const prefixFull = document.getText(new vscode.Range(0, 0, position.line, position.character))
    const suffixFull = document.getText(
      new vscode.Range(position.line, position.character, document.lineCount - 1, document.lineAt(document.lineCount - 1).text.length),
    )
    const docKey = document.uri.toString()
    const last = this.lastSuggestion
    if (last && last.docKey === docKey && last.version !== versionAtEntry) {
      // The document only grew by typing if the old prefix is still a
      // prefix of the new one; the difference is what the user typed.
      // The text after the cursor must be exactly what it was.
      if (prefixFull.startsWith(last.prefix) && suffixFull === last.suffix) {
        const typed = prefixFull.slice(last.prefix.length)
        const rest = typedAheadRemainder(last.text, typed)
        if (rest !== undefined) {
          this.lastSuggestion = {
            text: rest,
            docKey,
            version: versionAtEntry,
            prefix: prefixFull,
            suffix: suffixFull,
          }
          return [this.makeItem(rest, document, position)]
        }
      }
      this.lastSuggestion = undefined
    }

    const debounceMs = this.debounceMs
    if (debounceMs > 0) {
      const cancelled = await new Promise<boolean>((resolve) => {
        const t = setTimeout(() => {
          sub.dispose()
          resolve(false)
        }, debounceMs)
        const sub = token.onCancellationRequested(() => {
          clearTimeout(t)
          sub.dispose()
          resolve(true)
        })
      })
      if (cancelled || token.isCancellationRequested) return undefined
    }

    // Staleness: version or position must not have moved during the wait.
    const versionAtRequest = document.version
    const prefixNow = document.getText(new vscode.Range(0, 0, position.line, position.character))
    const suffixNow = document.getText(
      new vscode.Range(position.line, position.character, document.lineCount - 1, document.lineAt(document.lineCount - 1).text.length),
    )
    const { prefix, suffix } = clipWindows(prefixNow, suffixNow, 2000)

    const model = this.modelSetting
    if (!model) {
      // Before the endpoint: without a model only the hint is shown (spec 9).
      this.hintNoModelOnce()
      return undefined
    }
    const resolved = await this.resolveEndpoint()
    if (!resolved || token.isCancellationRequested) return undefined

    const cacheKey = completionCacheKey({
      model,
      origin: resolved.origin,
      languageId: document.languageId,
      prefix,
      suffix,
    })
    const cached = this.cache.get(cacheKey)
    if (cached !== undefined) {
      this.lastSuggestion = { text: cached, docKey, version: versionAtRequest, prefix: prefixNow, suffix: suffixNow }
      return [this.makeItem(cached, document, position)]
    }

    const neighbours = this.formatVisibleNeighbours(document)
    const { system, user } = buildCompletionPrompt({
      prefix,
      suffix,
      languageId: document.languageId,
      fileName: relativePath(document.uri),
      neighbours,
    })

    const controller = new AbortController()
    const cancelSub = token.onCancellationRequested(() => controller.abort())
    let raw: string | undefined
    try {
      raw = await this.send(system, user, { signal: controller.signal })
    } finally {
      cancelSub.dispose()
    }
    if (raw === undefined || token.isCancellationRequested) return undefined
    if (document.version !== versionAtRequest) return undefined

    const eol = document.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n"
    const cleaned = cleanCompletion(raw, { prefix: prefixNow, suffix: suffixNow, eol })
    if (cleaned === undefined) return undefined

    this.cache.set(cacheKey, cleaned)
    this.lastSuggestion = { text: cleaned, docKey, version: versionAtRequest, prefix: prefixNow, suffix: suffixNow }
    this.markUsed()
    return [this.makeItem(cleaned, document, position)]
  }

  /**
   * Neighbour context from the open editors: de-duplicated by document
   * (split editors of the same file count once), every neighbour through
   * the same {@link canSuggestFor} guard (workspace, sensitive names,
   * trust...), workspace-relative names only, total text capped.
   */
  private formatVisibleNeighbours(document: vscode.TextDocument): string {
    const seen = new Set<string>()
    const neighbours: Array<{ name: string; text: string }> = []
    for (const editor of vscode.window.visibleTextEditors) {
      const doc = editor.document
      if (doc === document) continue
      const key = doc.uri.toString()
      if (seen.has(key)) continue
      seen.add(key)
      if (!this.canSuggestFor(doc)) continue
      neighbours.push({ name: relativePath(doc.uri), text: doc.getText() })
    }
    return formatNeighbours(neighbours)
  }

  private makeItem(text: string, document: vscode.TextDocument, position: vscode.Position): vscode.InlineCompletionItem {
    const item = new vscode.InlineCompletionItem(text, new vscode.Range(position, position))
    item.command = {
      title: "Sugestão aceite",
      command: "opencodeChat.completionAccepted",
      arguments: [],
    }
    // Ghost text wins over next edit: offering a ghost item clears any
    // pending next edit for this document (spec 21).
    this.nextEdit?.noteGhostOffered(document.uri.toString())
    return item
  }

  private inWorkspace(document: vscode.TextDocument): boolean {
    const folders = vscode.workspace.workspaceFolders
    if (!folders || folders.length === 0) return false
    return isInsideFolders(
      document.uri.fsPath,
      folders.map((f) => f.uri.fsPath),
      process.platform,
      realPathResolver,
    )
  }

  /** Accepted ghost completion: ask for the next edit (spec l). */
  notifyCompletionAccepted(editor: vscode.TextEditor): void {
    this.nextEdit?.notifyCompletionAccepted(editor)
  }

  /** Test-support snapshot (spec 25): no key, no prompt text. */
  completionsState(): {
    enabled: boolean
    statusText: string
    paused: boolean
    nextEdit: { line: number; oldText: string; newText: string } | null
    atCursor: boolean
    lastGhost: string | null
  } {
    return {
      enabled: this.isEnabled,
      statusText: completionsStatusText(this.isEnabled, this.failuresPaused),
      paused: this.failuresPaused,
      nextEdit: this.nextEdit?.stateSnapshot() ?? null,
      atCursor: this.nextEdit?.atCursor() ?? false,
      lastGhost: this.lastSuggestion?.text ?? null,
    }
  }

  /** Test-support consent (spec 25): stores consent as the notification would. */
  async setCompletionsConsentForTest(origin: string, allow: boolean): Promise<void> {
    this.consentRefusedThisSession.delete(origin)
    await this.storeConsent(origin, allow)
  }

  dispose(): void {
    if (this.pauseTimer) {
      clearTimeout(this.pauseTimer)
      this.pauseTimer = undefined
    }
    for (const d of this.disposables) d.dispose()
    this.statusBar.dispose()
  }
}

/**
 * Register the completions feature (provider, key/toggle commands, status
 * bar, next-edit manager). Called from `extension.ts` activation. The
 * accepted-ghost trigger is the single path: the item command runs
 * `notifyCompletionAccepted` on the feature, which schedules the next edit.
 *
 * Returns the feature too: `extension.ts` keeps it so the test-only
 * commands (`src/testCommands.ts`, specs 25) can read its state — the
 * feature is not in the public API otherwise.
 */
export function registerCompletions(
  ctx: vscode.ExtensionContext,
  deps: CompletionsDeps,
): { disposable: vscode.Disposable; feature: CompletionsFeature } {
  const feature = new CompletionsFeature(ctx, deps)
  const accepted = vscode.commands.registerCommand("opencodeChat.completionAccepted", () => {
    const editor = vscode.window.activeTextEditor
    if (editor) feature.notifyCompletionAccepted(editor)
  })
  return { disposable: vscode.Disposable.from(feature, accepted), feature }
}
