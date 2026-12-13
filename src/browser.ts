/**
 * VS Code side of the browser agent (T68): the "Anexar captura de
 * página" flow. Pure logic (preset, mention parsing, prompt texts and
 * image extraction) lives in `src/core/browser.ts`; this file only drives
 * dialogs, the temporary session outbox and the chip.
 *
 * The screenshot asks for a URL, requires the `playwright` MCP
 * connected, then uses a short-lived temp session — like the commit
 * message flow (`generateCommitMessage`) — that may only navigate and
 * take a screenshot, with progress cancellable in `withProgress`. The
 * temp session is deleted in every case (cancel, error, success); its
 * permission/question requests are rejected automatically, never shown
 * and never blocking. The image is taken from the completed screenshot
 * tool part (`state.attachments`, a `FilePart` with a `data:` URL) and
 * validated with `toImageAttachment` before it becomes an image chip of
 * the conversation where the command started; if that conversation's
 * session changed meanwhile, the chip is not silently added there.
 */
import { randomUUID } from "node:crypto"
import * as vscode from "vscode"
import type { IOpencodeBridge, PromptArgs } from "./bridgeTypes"
import type { ChipWithPart } from "./context"
import { toImageAttachment } from "./core/attachments"
import {
  assistantErrorText,
  browserChipLabel,
  browserScreenshotPrompt,
  cleanBrowserUrl,
  hasAssistantText,
  hasCompletedScreenshot,
  lastScreenshotImage,
  playwrightNotice,
  SCREENSHOT_TIMEOUT_MS,
  SCREENSHOT_TOOLS,
} from "./core/browser"
import { safeExternalUrl } from "./core/links"
import { isFileNotFoundError } from "./core/paths"
import { parseProjectConfigOrEmpty } from "./core/mcp"
import { showModal } from "./testHooks"

/** The bridge calls the screenshot flow needs (a subset of `IOpencodeBridge`, easy to fake). */
export interface BrowserBridge {
  createSession(title?: string): Promise<string>
  prompt(sessionID: string, args: PromptArgs): Promise<void>
  deleteSession(sessionID: string): Promise<void>
  abort(sessionID: string): Promise<void>
  getStatus(sessionID: string): Promise<"busy" | "idle">
  rawMessages?(sessionID: string): Promise<unknown[]>
  replyPermission(sessionID: string, permissionID: string, response: "reject"): Promise<void>
  rejectQuestion?(questionID: string): Promise<void>
  mcpStatus?(): Promise<Array<{ name: string; status: string }>>
}

/** Host callbacks the screenshot flow needs from the conversation. */
export interface BrowserHost {
  /** Posts an error notice to the chat (pt-PT). */
  postError(message: string): void
  /** Logs a line to the output channel. */
  log(line: string): void
  /** The bridge of the current connection. */
  bridge(): BrowserBridge | undefined
  /** Adds a chip to this conversation and posts it. */
  addChip(item: ChipWithPart): void
  /** Chips currently attached, for the image count limit. */
  chipCount(): number
  /** Session id of this conversation right now (re-checked after awaits). */
  activeSessionID(): string | undefined
  /** Whether this conversation was disposed. */
  isDisposed(): boolean
  /** The active model (`"provider/modelo"`) of the conversation. */
  activeModelID(): string | undefined
  /**
   * The active model does not read images (`ModelOption.images === false`)
   * — same check the T51 image chips use.
   */
  modelSupportsImages(): boolean | undefined
  /** Known primary agent for the temp prompt (resolved by the caller). */
  agentForSend(): string
  /** Creates the temp-session owner the caller tracks for permission routing. */
  createScreenshotSession?(bridge: BrowserBridge): ScreenshotSession
  /**
   * Same not-connected action as the `@browser` mention (`offerMcpNotConnected`
   * on the conversation): shows the pt-PT notice and, on the offered
   * action, runs the preset/connect/restart flow. The capture stops —
   * the user runs the command again afterwards.
   */
  offerMcpNotConnected(servers: readonly { name: string; status: string }[]): Promise<boolean>
}

/** delay without vscode — kept local so this file stays testable without timers mocks */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Asks the user for a URL in an InputBox (http/https only, validated with
 * `safeExternalUrl`); `undefined` on cancel. Used by the `@browser`
 * mention and by "Anexar captura de página".
 */
export async function askBrowserUrl(title: string): Promise<string | undefined> {
  const raw = await vscode.window.showInputBox({
    title,
    prompt: "URL da página (só http/https)",
    placeHolder: "https://exemplo.com/pagina",
    validateInput: (value) => (cleanBrowserUrl(value, safeExternalUrl) ? undefined : "URL inválido: usa um endereço https://… ou http://…"),
  })
  if (raw === undefined) return undefined
  return cleanBrowserUrl(raw, safeExternalUrl)
}

/**
 * The pt-PT notice when the `playwright` MCP is not connected, with the
 * "Adicionar preset" / "Ligar" / "Reiniciar servidor" action. Returns the
 * chosen action, or `undefined` on cancel/dismiss. `presetSavedNotRunning`
 * (project config has `mcp.playwright` but the server does not list it)
 * switches the notice to the restart offer.
 */
export async function playwrightNoticeAction(
  servers: readonly { name: string; status: string }[],
  presetSavedNotRunning = false,
): Promise<string | undefined> {
  const server = servers.find((s) => s.name === "playwright")
  const { message, action } = playwrightNotice(server !== undefined, presetSavedNotRunning)
  return showModal(message, action)
}

/**
 * Reads the project config files of a folder: whether `opencode.json`
 * exists (with its text) and whether `opencode.jsonc` exists.
 */
export async function readProjectConfigs(folder: { uri: vscode.Uri }): Promise<{
  cfgText: string
  cfgExists: boolean
  jsoncExists: boolean
}> {
  const cfgUri = vscode.Uri.joinPath(folder.uri, "opencode.json")
  const jsoncUri = vscode.Uri.joinPath(folder.uri, "opencode.jsonc")
  let cfgText = ""
  let cfgExists = true
  try {
    cfgText = new TextDecoder().decode(await vscode.workspace.fs.readFile(cfgUri))
  } catch (err) {
    if (isFileNotFoundError(err)) cfgExists = false
    else throw err
  }
  let jsoncExists = true
  try {
    await vscode.workspace.fs.stat(jsoncUri)
  } catch {
    jsoncExists = false
  }
  return { cfgText, cfgExists, jsoncExists }
}

/**
 * Whether the project `opencode.json` parses as valid JSON (or is absent).
 * An invalid JSON file is reported (pt-PT) before any confirmation, never
 * discovered after it. Read errors that are not "not found" throw — the
 * caller shows a pt-PT error instead of an unhandled rejection.
 */
export async function projectConfigValidJson(folder: { uri: vscode.Uri }): Promise<boolean> {
  const { cfgText, cfgExists } = await readProjectConfigs(folder)
  if (!cfgExists) return true
  return parseProjectConfigOrEmpty(cfgText) !== undefined
}

/**
 * Temporary screenshot session owner: tracks the temp session id, rejects
 * its permission/question requests (only the two Playwright tools are
 * enabled, and nothing else is auto-approved), and deletes the session
 * in every case.
 */
export class ScreenshotSession {
  private tempID: string | undefined
  private disposed = false

  constructor(
    private readonly host: BrowserHost,
    private readonly bridge: BrowserBridge,
  ) {}

  get sessionID(): string | undefined {
    return this.tempID
  }

  /** Bridge events of the temp session (from the runtime hook, before routing). */
  onEvent(ev: { kind: string; sessionID?: string; request?: { id: string; sessionID: string } }): boolean {
    const temp = this.tempID
    if (!temp || this.disposed) return false
    const sid = ev.kind === "permission" || ev.kind === "question" ? ev.request?.sessionID : ev.sessionID
    if (sid !== temp) return false
    if (ev.kind === "permission" && ev.request) {
      void this.bridge.replyPermission(temp, ev.request.id, "reject").catch((err) =>
        this.host.log(`[browser] recusar permissão da sessão temporária falhou: ${err instanceof Error ? err.message : String(err)}`),
      )
    } else if (ev.kind === "question" && ev.request) {
      void this.bridge.rejectQuestion?.(ev.request.id).catch((err) =>
        this.host.log(`[browser] recusar pergunta da sessão temporária falhou: ${err instanceof Error ? err.message : String(err)}`),
      )
    }
    return true
  }

  /**
   * Creates the temp session and sends the short screenshot prompt with
   * only the two Playwright tools enabled. The model is the active model
   * of the conversation; the agent is the one the host resolves.
   */
  async start(url: string): Promise<void> {
    const modelID = (this.host.activeModelID() ?? "").trim()
    if (!modelID) throw new Error("Sem modelo activo para tirar a captura.")
    const slash = modelID.indexOf("/")
    const providerID = slash > 0 ? modelID.slice(0, slash) : "opencode-go"
    const bareModel = slash > 0 ? modelID.slice(slash + 1) : modelID
    this.tempID = await this.bridge.createSession("Captura de página")
    await this.bridge.prompt(this.tempID, {
      parts: [{ type: "text", text: browserScreenshotPrompt(url) }],
      providerID,
      modelID: bareModel,
      agent: this.host.agentForSend(),
      tools: { ...SCREENSHOT_TOOLS },
    })
  }

  /**
   * Waits for the screenshot image, honouring cancel, disposal and the
   * time limit. Stops as soon as a completed screenshot part with an
   * image exists — also while the session is still `busy` — so a turn
   * that goes on after the screenshot does not delay the chip; the
   * caller aborts the temp session before deleting it. After the owning
   * conversation is disposed the wait ends quietly ("cancelled") without
   * posting an error.
   */
  async waitForImage(
    token: { isCancellationRequested: boolean; onCancellationRequested(cb: () => void): vscode.Disposable },
  ): Promise<{ mime: string; filename: string; url: string } | "cancelled"> {
    const temp = this.tempID
    if (!temp) throw new Error("A sessão temporária não foi criada.")
    const started = Date.now()
    let seenBusy = false
    let emptyIdlePolls = 0
    let cancelDisposable: vscode.Disposable | undefined
    const cancelled = new Promise<"cancelled">((resolve) => {
      cancelDisposable = token.onCancellationRequested(() => resolve("cancelled"))
    })
    try {
      while (Date.now() - started < SCREENSHOT_TIMEOUT_MS) {
        if (token.isCancellationRequested || this.disposed || this.host.isDisposed()) return "cancelled"
        const raw = this.bridge.rawMessages ? await this.bridge.rawMessages(temp) : undefined
        const image = lastScreenshotImage(raw)
        if (image) return image
        const status = await this.bridge.getStatus(temp)
        if (status === "busy") {
          seenBusy = true
          emptyIdlePolls = 0
        } else if (seenBusy || Date.now() - started > 15_000) {
          emptyIdlePolls++
          if (emptyIdlePolls >= 3) {
            const assistantError = assistantErrorText(raw)
            if (assistantError) {
              throw new Error(`A captura falhou: ${assistantError}`)
            }
            if (hasCompletedScreenshot(raw)) {
              throw new Error(
                "A captura não devolveu imagem utilizável: o servidor concluiu a captura mas a imagem não veio como anexo (data:). Verifica se o servidor MCP playwright está ligado e tenta outra vez.",
              )
            }
            if (hasAssistantText(raw)) {
              throw new Error("A captura não devolveu imagem. Verifica se o servidor MCP playwright está ligado e tenta outra vez.")
            }
            throw new Error("A sessão temporária terminou sem resposta do modelo. Vê o canal de saída do OpenCode.")
          }
        }
        const raced = await Promise.race([sleep(500).then(() => "tick" as const), cancelled])
        if (raced === "cancelled") return "cancelled"
      }
      throw new Error("A captura de página demorou demais (120 s).")
    } finally {
      cancelDisposable?.dispose()
    }
  }

  /** Cancels (aborts) the temp session; the caller deletes it afterwards in every case. */
  async cancel(): Promise<void> {
    const temp = this.tempID
    if (!temp) return
    try {
      await this.bridge.abort(temp)
    } catch (err) {
      this.host.log(`[browser] parar a sessão temporária falhou: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  /** Deletes the temp session — called in every case (success, cancel and error). */
  async delete(): Promise<void> {
    const temp = this.tempID
    if (!temp) return
    this.tempID = undefined
    try {
      await this.bridge.deleteSession(temp)
    } catch (err) {
      this.host.log(`[browser] apagar a sessão temporária da captura falhou: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  dispose(): void {
    this.disposed = true
  }
}

/**
 * "Anexar captura de página" (T68): asks for the URL, requires the
 * `playwright` MCP connected (same notice as the `@browser` mention),
 * warns like the T51 image chips when the active model cannot read
 * images, then captures the page through a temp session and attaches
 * the image to the conversation where the command started. If that
 * conversation's session changed meanwhile, the chip is not added there
 * without telling the user.
 */
export async function attachPageScreenshot(host: BrowserHost): Promise<void> {
  const startedSessionID = host.activeSessionID()
  const bridge = host.bridge()
  if (!bridge?.mcpStatus) {
    host.postError("Sem ligação ao servidor OpenCode.")
    return
  }
  let servers: Array<{ name: string; status: string }> = []
  try {
    servers = await bridge.mcpStatus()
  } catch (err) {
    host.log(`[browser] ler servidores MCP falhou: ${err instanceof Error ? err.message : String(err)}`)
    host.postError("Não foi possível ler o estado dos servidores MCP.")
    return
  }
  const playwright = servers.find((s) => s.name === "playwright")
  if (playwright?.status !== "connected") {
    // Same action as the `@browser` mention (item 2): the host callback
    // runs the preset/connect/restart flow. The capture stops here; the
    // user runs the command again afterwards.
    await host.offerMcpNotConnected(servers)
    return
  }
  if (host.modelSupportsImages() === false) {
    host.postError("Este modelo não está configurado para ler imagens: a captura não pode ser anexada.")
    return
  }
  const url = await askBrowserUrl("Anexar captura de página")
  if (url === undefined) return
  const session = host.createScreenshotSession ? host.createScreenshotSession(bridge) : new ScreenshotSession(host, bridge)
  try {
    await session.start(url)
    const result = await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: "OpenCode: a tirar captura da página…",
        cancellable: true,
      },
      async (_progress, token) => session.waitForImage(token),
    )
    if (result === "cancelled") {
      await session.cancel()
      return
    }
    const attached = host.chipCount()
    const checked = toImageAttachment(
      {
        mime: result.mime,
        filename: result.filename || undefined,
        dataBase64: result.url.slice(result.url.indexOf(",") + 1),
      },
      attached,
    )
    if ("error" in checked) {
      host.postError(checked.error)
      return
    }
    const { mime, filename, url: dataUrl } = checked.image
    if (host.activeSessionID() !== startedSessionID) {
      host.postError("A sessão mudou durante a captura: a imagem não foi anexada. Volta à conversa anterior e tenta outra vez.")
      return
    }
    if (host.isDisposed()) return
    host.addChip({
      chip: { id: randomUUID(), label: filename, kind: "image", thumb: dataUrl },
      part: { type: "file", mime, filename, url: dataUrl },
    })
    host.log(`[browser] captura de ${browserChipLabel(url)} anexada como ${filename}`)
  } catch (err) {
    if (!host.isDisposed()) host.postError(err instanceof Error ? err.message : String(err))
  } finally {
    // Abort before deleting (item 10): a still-running temp turn must be
    // stopped first; delete() is a no-op without a session id.
    await session.cancel()
    await session.delete()
    session.dispose()
  }
}
