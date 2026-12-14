// Webview do chat OpenCode. JS puro, sem dependências.
(function () {
  "use strict"
  const vscode = acquireVsCodeApi()
  const saved = vscode.getState() || {}

  // Cópia dos incorporados de src/core/slash.ts, até a extensão enviar a lista.
  const BUILTIN_SLASH_COMMANDS = [
    { name: "new", description: "Nova sessão", source: "builtin" },
    { name: "sessions", description: "Listar sessões", source: "builtin" },
    { name: "compact", description: "Resumir a sessão (compactar contexto)", source: "builtin" },
    { name: "model", description: "Escolher o modelo", source: "builtin" },
    { name: "effort", description: "Escolher o esforço (variante) do modelo", source: "builtin" },
    { name: "plan", description: "Mudar para o agente plan", source: "builtin" },
    { name: "build", description: "Mudar para o agente build", source: "builtin" },
    { name: "tools", description: "Listar as ferramentas do modelo", source: "builtin" },
    { name: "agents", description: "Listar os agentes configurados", source: "builtin" },
    { name: "undo", description: "Desfazer a última mensagem", source: "builtin" },
    { name: "redo", description: "Refazer a última mensagem desfeita", source: "builtin" },
    { name: "init", description: "Criar ou atualizar o AGENTS.md", source: "builtin" },
    { name: "fork", description: "Ramificar a sessão", source: "builtin" },
    { name: "rename", description: "Mudar o nome da sessão", source: "builtin" },
    { name: "copy", description: "Copiar a última resposta", source: "builtin" },
    { name: "export", description: "Exportar a conversa", source: "builtin" },
    { name: "bookmarks", description: "Ver respostas marcadas", source: "builtin" },
    { name: "mcp", description: "Gerir servidores MCP", source: "builtin" },
    { name: "hooks", description: "Ver hooks do ciclo de vida", source: "builtin" },
    { name: "memory", description: "Memória e regras do projeto", source: "builtin" },
    { name: "review-plan", description: "Rever plano", source: "builtin" },
    // T59: side question (fork + plan agent, card above the composer)
    { name: "btw", description: "Pergunta lateral sem entrar na conversa", source: "builtin" },
    // T63
    { name: "tasks", description: "Tarefas em execução", source: "builtin" },
    { name: "output-style", description: "Escolher o estilo de saída", source: "builtin" },
    { name: "permissions", description: "Regras de permissão do projeto", source: "builtin" },
    { name: "plugins", description: "Gerir plugins do projeto", source: "builtin" },
  ]

  const S = {
    models: [],
    model: saved.model || "",
    agent: saved.agent || "",
    // Sessão desta conversa (T42): entra no estado guardado para o
    // serializador religar um separador restaurado à mesma sessão.
    sessionID: saved.sessionID || "",
    // O modo não se guarda no estado da vista: vive só em memória na extensão
    // e cada arranque começa em "ask" (vem no `init`).
    mode: "",
    busy: false,
    // Barra "Refazer" (T17): a extensão é quem sabe se a sessão está revertida
    // (`redoAvailable`); um `sessionReset` apaga-a, um `redoAvailable` a seguir
    // pode voltar a mostrá-la.
    canRedo: false,
    slashCommands: BUILTIN_SLASH_COMMANDS.map((c) => ({ ...c })),
    slashIndex: 0,
    slashDismissedFor: null,
    mentionResults: [],
    mentionItems: [],
    mentionResultsQuery: null,
    mentionIndex: 0,
    mentionTimer: 0,
    mentionDismissedFor: null,
    mentionPendingQuery: null,
    parts: new Map(), // partID -> { part, el }
    blocks: new Map(), // messageID -> elemento do bloco
    // Tools compactas (T36): parts expandidas pelo utilizador (por id; o
    // primeiro id de um grupo guarda o estado do grupo), primeira vez que
    // uma tool foi vista a correr/pendente e primeira vez concluída/erro
    // (a duração da linha `task` sai daqui), e a linha única de custo por
    // turno do assistente, por messageID.
    toolExpanded: new Set(),
    toolFirstSeen: new Map(),
    toolFinishedAt: new Map(),
    turnTotals: new Map(),
    // Bolhas do utilizador por id corrente -> { box, ref }: o id começa
    // provisório nas enviadas ao vivo e passa ao real do servidor quando
    // chega `userMessageID` (T17); o botão lê sempre o `ref` actual.
    userBlocks: new Map(),
    // Edição inline de um pedido anterior (T54): messageID da bolha que
    // está a ser editada (só uma de cada vez) — o editor vive dentro da
    // bolha e desaparece ao cancelar/reenviar/reset.
    editingMessageID: null,
    permissions: new Map(), // permissionID -> elemento
    // Perguntas do agente (tool `question`): questionID -> { card, request,
    // picks: [{ selected: Set<label>, custom: string }], tab, sent }.
    questions: new Map(),
    todos: [],
    todosOpen: true,
    // Mensagens em fila com o agente ocupado (T18): a lista vem da extensão
    // (`queueChanged`) e substitui a anterior. `queuePaused` é o `paused` da
    // mesma mensagem: um erro de quota/`session.error` parou a fila e ela só
    // volta com o "Retomar fila" (ou um envio à mão).
    queue: [],
    queuePaused: false,
    // Ficheiros alterados pela sessão (T20): a lista vem da extensão
    // (`fileChanges`, do `session.diff`) e substitui a anterior; só caminho
    // e contagens chegam aqui — os conteúdos ficam na extensão. Barra do
    // working set (T37): recolhida por omissão, expande para a lista.
    changes: [],
    changesOpen: false,
    // Comentários pendentes nos diffs (T69): o número vem da extensão
    // (`diffComments`); > 0 mostra o botão "Enviar comentários (N)".
    diffCommentsCount: 0,
    // Diff inline (T37): blocos já mantidos/desfeitos (recolhidos a uma
    // linha, por id de part), cliques Manter/Desfazer à espera da
    // confirmação da extensão (`fileChanges` sem o ficheiro) e blocos com
    // todas as linhas mostradas.
    diffResolved: new Map(),
    diffPending: new Map(),
    diffShowAll: new Set(),
    // Contexto implícito (T21): a sugestão do editor activo (ficheiro ou
    // selecção) vem da extensão (`implicitContext`, substitui a anterior,
    // `null` esconde); aqui só se pinta o chip esbatido e o clique pede a
    // activação. Não entra no estado guardado da vista: a extensão volta a
    // dizê-la ao arrancar/recriar.
    implicitContext: null,
    // Última mensagem do utilizador (T18): o ↑ com o input vazio recupera-a.
    // Não se guarda no estado da vista; o histórico reposto volta a enchê-la.
    lastUserText: "",
    // Barra do compositor (T35): início da sessão (epoch ms da primeira
    // mensagem, vem da extensão em `sessionTime`), lista de subagentes
    // aberta/fechada e o rascunho guardado ao abrir o menu de slash pelo
    // botão `/` (repõe-se ao fechar com Esc).
    sessionStartedAt: undefined,
    agentsOpen: false,
    // Esforço por modelo (T41): mapa modelo -> variante escolhida, só de
    // leitura visual — a extensão é quem resolve e guarda (`effortChanged`
    // enche-o, chaveado por modelo). Não entra no estado guardado da vista:
    // a extensão volta a dizê-lo ao abrir/recriar. `effortOpen`: o menu da
    // pílula do esforço está aberto.
    effortByModel: {},
    effortOpen: false,
    // Menu da pílula do modo de permissão aberto.
    modeOpen: false,
    // Agentes (T52): os primários vêm da extensão (`agentsChanged`); aqui
    // só se pinta a pílula do agente e o seu menu. O nome activo guarda-se
    // no estado da vista como hoje (a extensão é quem o persiste por
    // conversa e o repõe com `agentsChanged`); sem lista conhecida, a
    // pílula cai para build/plan. `agentPickerOpen`: o menu está aberto.
    primaryAgents: [],
    agentPickerOpen: false,
    // Grafo do projeto (T45): a fotografia vem da extensão (`graphChanged`,
    // substitui a anterior); aqui só se pinta a pílula e se pede a geração
    // com um clique. Não entra no estado guardado da vista.
    graph: null,
    graphBuilding: false,
    // Servidores MCP (T53): a fotografia e o resumo vêm da extensão
    // (`mcpChanged`, substituem os anteriores); aqui só se pinta a pílula
    // (escondida sem problemas) e se pede o painel com um clique. Não entra
    // no estado guardado da vista.
    mcpServers: [],
    mcpSummary: null,
    // T63: tarefas em execução (subagentes + bash a correr) da extensão
    // (`runningTasks`, substitui a anterior); a pílula "N tarefas" só
    // aparece com lista não vazia e o clique abre o QuickPick `/tasks`.
    runningTasks: [],
    // Estilo de saída (T70): id + rótulo vêm da extensão
    // (`outputStyleChanged`, substituem os anteriores); aqui só se pinta a
    // pílula (escondida no "Padrão") e se pede o QuickPick com um clique.
    // A linha de estado personalizada vem também na extensão (`statusLine`,
    // texto já limpo); os dois partilham uma área compacta na barra.
    outputStyleID: "",
    outputStyleLabel: "",
    statusLineText: "",
    // Voz (T71): gravação do ditado (vem só da extensão em
    // `dictationState`, nunca um palpite daqui) e leitura em voz alta
    // deste webview (que turno está a ler; um de cada vez).
    dictationRecording: false,
    speakingTurnID: "",
    // Respostas marcadas (T50): a lista da sessão vem da extensão
    // (`bookmarks`, substitui a anterior); aqui só se marca o turno e se
    // mantém o botão "Desmarcar". Turnos hoje sem barra (ainda a chegar)
    // ficam marcados mal são criados.
    bookmarks: [],
    bookmarkedIDs: new Set(),
    // Barras de acções dos turnos do assistente (T50): messageID -> { bar,
    // copyBtn, bookmarkBtn } e messageID -> createdAt com data conhecida.
    turnActions: new Map(),
    turnCreatedAt: new Map(),
    // Barra de revisão do plano (T56): { messageID, opened } do último
    // turno Plan com texto, ou null sem plano (a barra esconde-se). O
    // texto do documento nunca vive aqui — viaja das acções para a
    // extensão. Não entra no estado guardado da vista: a extensão
    // repõe-a no `init`/reposição (planReview, substitui a anterior).
    planReview: null,
    // Quick Chat (T60): a barra efémera aparece só quando a extensão manda
    // `quickChat` com `quick: true` (esta conversa é uma quick chat); o
    // "Manter" pede `keepQuickChat` e a extensão confirma com `quick: false`.
    quickChat: false,
    // T59: cartão de pergunta lateral (/btw) acima do compositor; a
    // fotografia vem da extensão (`sideQuestion`, substitui a anterior).
    sideQuestion: null,
    slashButtonDraft: null,
    // Modo shell do compositor (T48): `!` como primeiro carácter de um
    // composer vazio entra no modo (chip "Shell", input mono); Backspace
    // com o input vazio ou Esc saem. Não entra no estado guardado.
    shellMode: false,
    // Procura na conversa (T49): barra acima do input, opções dos botões e
    // estado vivo dos matches. Não entra no estado guardado da vista — a
    // barra reabre fechada a cada sessão da vista; os destaques vivem só
    // nos nós de texto do transcript e somem ao fechar/re-renderizar.
    find: { open: false, query: "", caseSensitive: false, wholeWord: false, regex: false, current: -1, marks: [] },
    // Imagens (T51): anexadas à próxima mensagem, ainda a ser lidas, e envio à espera delas.
    images: 0,
    imagesReading: 0,
    // T73: modelo real atrás de cada alias, por modelID (vem da extensão em
    // `modelAliases`, substitui o anterior; vazia limpa). Só se pinta a
    // pílula do modelo — nome curto + "→ real" que encolhe primeiro.
    modelAliases: {},
    sendAfterImages: false,
    // Entrega escolhida para o envio à espera de imagens lidas (T55): a
    // mesma de `send(delivery)`, guardada para o `send()` que corre quando a
    // leitura acaba. `sendMenuOpen`: o menu do botão dividido está aberto.
    sendAfterImagesDelivery: undefined,
    sendMenuOpen: false,
    dirty: new Set(),
    raf: 0,
  }

  // ---------- helpers ----------
  function h(tag, cls, text) {
    const e = document.createElement(tag)
    if (cls) e.className = cls
    if (text != null) e.textContent = text
    return e
  }
  function post(msg) {
    vscode.postMessage(msg)
  }
  function saveState() {
    // Sem o modo: persiste-lo aqui faria um acceptEdits sobreviver ao rearranque.
    vscode.setState({ model: S.model, agent: S.agent, sessionID: S.sessionID })
  }
  function esc(s) {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")
  }

  // ---------- slash commands (duplica src/core/slash.ts: JS puro sem imports) ----------
  function slashFold(s) {
    return String(s || "")
      .normalize("NFD")
      .replace(/\p{M}/gu, "")
      .toLowerCase()
  }
  function slashMenuQuery(text) {
    if (!text.startsWith("/") || /\s/.test(text)) return undefined
    return text.slice(1)
  }
  function filterSlashCommands(commands, query) {
    const q = slashFold((query || "").trim().replace(/^\//, ""))
    if (!q) return commands.slice()
    const byPrefix = commands.filter((c) => slashFold(c.name).startsWith(q))
    if (byPrefix.length > 0) return byPrefix
    return commands.filter((c) => slashFold(c.name).includes(q) || slashFold(c.description).includes(q))
  }

  // ---------- modo shell `!` (T48; duplica src/core/shell.ts) ----------
  // Manter em sincronia com o núcleo: um `!` inicial sai, os espaços das
  // pontas aparam-se, vazio e >4000 chars rejeitam-se. O modo dedicado
  // (chip "Shell") guarda o texto SEM o `!`; o texto normal que começa
  // por `!` também é comando (comportamento Copilot). A extensão valida
  // de novo e corre só via `session.shell` — nunca neste host.
  const SHELL_COMMAND_MAX_LENGTH_JS = 4000
  function parseShellInputJs(raw) {
    if (typeof raw !== "string") return { kind: "empty" }
    const trimmed = raw.trim()
    const withoutBang = trimmed.startsWith("!") ? trimmed.slice(1).trim() : trimmed
    if (withoutBang === "") return { kind: "empty" }
    if (withoutBang.length > SHELL_COMMAND_MAX_LENGTH_JS) return { kind: "too-long", command: withoutBang }
    return { kind: "shell", command: withoutBang }
  }
  function isShellTextJs(text) {
    return typeof text === "string" && text.trimStart().startsWith("!")
  }

  // ---------- voz (T71; duplica src/core/voice.ts: JS puro sem imports) ----------
  // A extracção do texto de leitura (Markdown -> fala), os pedaços de
  // ≤200 chars, a escolha da voz pt-PT/pt/predefinida e a regra de
  // inserção do ditado no cursor vivem no núcleo; aqui repetem-se
  // porque o webview não importa módulos. Manter em sincronia.
  // BEGIN VOICE COPY
  const SPEECH_CHUNK_MAX_JS = 200
  function dropCodeBlocksJs(text) {
    const lines = text.split("\n")
    const kept = []
    let fence = ""
    let inIndented = false
    let prevBlank = true
    let listOpen = false
    for (const line of lines) {
      if (fence) {
        const close = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
        if (close && close[1][0] === fence[0] && close[1].length >= fence.length) {
          fence = ""
          prevBlank = true
          listOpen = false
        }
        continue
      }
      const open = /^[ \t]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (open && !(open[1][0] === "`" && open[2].indexOf("`") >= 0)) {
        fence = open[1]
        inIndented = false
        prevBlank = true
        listOpen = false
        continue
      }
      const isListItem = /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(line)
      const indented = line.trim() !== "" && /^(\t| {4})/.test(line)
      if (indented && (prevBlank || inIndented) && !listOpen) {
        inIndented = true
        prevBlank = false
        continue
      }
      if (line.trim() === "" && inIndented) {
        inIndented = false
        prevBlank = true
        kept.push(line)
        continue
      }
      inIndented = false
      if (line.trim() === "") {
        prevBlank = true
        kept.push(line)
        continue
      }
      if (!indented && !isListItem) listOpen = false
      else listOpen = true
      prevBlank = false
      kept.push(line)
    }
    return kept.join("\n")
  }
  function isBlockOpeningJs(line) {
    return (
      /^[ \t]{0,3}#{1,6}[ \t]+/.test(line) ||
      /^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/.test(line) ||
      /^[ \t]*\|/.test(line)
    )
  }
  function isTableSeparatorJs(line) {
    return /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/.test(line)
  }
  function endBlocksWithStopsJs(text) {
    return text
      .split("\n")
      .map((line) => {
        if (!isBlockOpeningJs(line) || isTableSeparatorJs(line)) return line
        let body = line.replace(/[ \t]+$/, "")
        body = body.replace(/(\|)\s*$/, "$1")
        if (body === "" || /[.!?…:;]["»”)]*\|?\s*$/.test(body)) return line
        if (body.endsWith("|")) body = body.slice(0, -1).replace(/[ \t]+$/, "") + ". |"
        else body = body + "."
        return body
      })
      .join("\n")
  }
  const CODE_OPEN_JS = "\uE000"
  const CODE_CLOSE_JS = "\uE002"
  function protectInlineCodeJs(text) {
    const spans = []
    const out = text.replace(/`([^`\n]+)`/g, (_m, inner) => {
      spans.push(inner)
      return CODE_OPEN_JS + String(spans.length - 1) + CODE_CLOSE_JS
    })
    return { text: out, spans }
  }
  function restoreInlineCodeJs(text, spans) {
    return text.replace(/\uE000(\d+)\uE002/g, (_m, n) => spans[Number(n)] || "")
  }
  function stripEmphasisMarksJs(text) {
    let out = text
    out = out.replace(/(^|[\s(["'«“‘])([*_]{1,3})(?=\S)([^*\n]+?)\2(?=$|[\s)\]"'»”’.,;:!?])/g, "$1$3")
    out = out.replace(/(\*\*\*|___)([^\n]+?)\1/g, "$2")
    out = out.replace(/(\*\*|__)([^\n]+?)\1/g, "$2")
    out = out.replace(/~~([^\n]+?)~~/g, "$1")
    return out
  }
  function decodeHtmlEntitiesJs(text) {
    return text
      .replace(/&nbsp;/gi, " ")
      .replace(/&lt;/gi, "<")
      .replace(/&gt;/gi, ">")
      .replace(/&quot;/gi, '"')
      .replace(/&#39;|&apos;/gi, "'")
      .replace(/&amp;/gi, "&")
  }
  function speechTextFromMarkdownJs(input) {
    if (typeof input !== "string" || input === "") return ""
    let text = input.replace(/\r\n?/g, "\n")
    text = dropCodeBlocksJs(text)
    text = endBlocksWithStopsJs(text)
    const protectedCode = protectInlineCodeJs(text)
    text = protectedCode.text
    text = text.replace(/<!--[\s\S]*?-->/g, " ")
    text = text.replace(/^\s*\[[^\]]+\]:\s*\S+.*$/gm, " ")
    text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    text = text.replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, "$1")
    text = text.replace(/<[a-z][a-z0-9+.-]*:[^>\s]*>/gi, " ")
    text = text.replace(/<[^>\s]+@[^>\s]+>/g, " ")
    text = text.replace(/\bhttps?:\/\/[^\s<>\]]+/gi, " ")
    text = text.replace(/\bwww\.[^\s<>\]]+/gi, " ")
    text = text.replace(/<\/?[a-z][^>]*>/gi, "")
    text = decodeHtmlEntitiesJs(text)
    text = text.replace(/\[([^\]\n]+)\]/g, "$1")
    text = text.replace(/^[ \t]*([-*_])([ \t]*\1){2,}[ \t]*$/gm, " ")
    text = text.replace(/^[ \t]*=+[ \t]*$/gm, " ")
    text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]*$/gm, " ")
    text = text.replace(/^[ \t]{0,3}>[ \t]?/gm, "")
    text = text.replace(/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)+\|?[ \t]*$/gm, " ")
    text = text.replace(/\|/g, " ")
    text = text.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?/gm, "")
    text = stripEmphasisMarksJs(text)
    text = text.replace(/`/g, "")
    text = restoreInlineCodeJs(text, protectedCode.spans)
    return text.replace(/\s+/g, " ").trim()
  }
  function splitSentencesJs(text) {
    const out = []
    let start = 0
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]
      if (ch !== "." && ch !== "!" && ch !== "?" && ch !== "…") continue
      let j = i
      while (j < text.length && ".!?…".indexOf(text[j]) >= 0) j++
      while (j < text.length && "\"»”)".indexOf(text[j]) >= 0) j++
      if (j >= text.length || /\s/.test(text[j])) {
        const piece = text.slice(start, j).trim()
        if (piece) out.push(piece)
        start = j
        i = j - 1
      } else {
        i = j - 1
      }
    }
    const tail = text.slice(start).trim()
    if (tail) out.push(tail)
    return out
  }
  function speechChunksJs(text, maxLength) {
    if (typeof text !== "string") return []
    const max =
      typeof maxLength === "number" && Number.isFinite(maxLength) && maxLength > 0
        ? Math.floor(maxLength)
        : SPEECH_CHUNK_MAX_JS
    const clean = text.replace(/\s+/g, " ").trim()
    if (clean === "") return []
    if (clean.length <= max) return [clean]
    const pieces = []
    for (const sentence of splitSentencesJs(clean)) {
      let rest = sentence
      while (rest.length > max) {
        let cut = rest.lastIndexOf(" ", max)
        if (cut <= 0) cut = max
        const piece = rest.slice(0, cut).trim()
        if (piece) pieces.push(piece)
        rest = rest.slice(cut).trim()
      }
      if (rest) pieces.push(rest)
    }
    const chunks = []
    let current = ""
    for (const piece of pieces) {
      if (current === "") current = piece
      else if (current.length + 1 + piece.length <= max) current += " " + piece
      else {
        chunks.push(current)
        current = piece
      }
    }
    if (current) chunks.push(current)
    return chunks
  }
  function voiceLangJs(voice) {
    return voice && typeof voice.lang === "string" ? voice.lang.replace(/_/g, "-").toLowerCase() : ""
  }
  function pickSpeechVoiceJs(voices) {
    const list = Array.isArray(voices) ? voices.filter((v) => !!v && typeof v === "object") : []
    const ptPT = list.find((v) => voiceLangJs(v).startsWith("pt-pt"))
    if (ptPT) return ptPT
    const pt = list.find((v) => {
      const lang = voiceLangJs(v)
      return lang === "pt" || lang.startsWith("pt-")
    })
    if (pt) return pt
    return list.find((v) => v.default === true) || list[0]
  }
  function dictatedInsertionJs(beforeCaret, dictated, afterCaret) {
    if (typeof dictated !== "string") return ""
    const text = dictated.trim()
    if (text === "") return ""
    const tail = typeof beforeCaret === "string" ? beforeCaret : ""
    const head = typeof afterCaret === "string" ? afterCaret : ""
    let out = tail === "" || /\s$/.test(tail) ? text : " " + text
    if (head !== "" && !/[\s.,;:!?…)\]"'»”’]/.test(head[0])) out += " "
    return out
  }
  // END VOICE COPY

  // ---------- pergunta lateral /btw (T59; duplica src/core/sideQuestions.ts) ----------
  // Só a formatação da citação para o compositor ("Perguntar sobre isto"):
  // prefixa /btw e cada linha com "> ", apara as pontas em branco e corta
  // seleções longas na última quebra dentro de 4000 chars. A extensão volta
  // a validar a pergunta ao enviar (parseBtwArgs) — aqui nada se decide.
  const BTW_QUOTE_MAX_LENGTH_JS = 4000
  function formatBtwQuoteJs(selected) {
    if (typeof selected !== "string") return undefined
    const lines = selected.replace(/\r\n?/g, "\n").split("\n")
    while (lines.length > 0 && lines[0].trim() === "") lines.shift()
    while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop()
    if (lines.length === 0) return undefined
    let body = lines.map((l) => (l.trim() === "" ? ">" : "> " + l.replace(/\s+$/u, ""))).join("\n")
    if (body.length > BTW_QUOTE_MAX_LENGTH_JS) {
      const cut = body.slice(0, BTW_QUOTE_MAX_LENGTH_JS)
      const lastBreak = cut.lastIndexOf("\n")
      body = (lastBreak > 0 ? cut.slice(0, lastBreak) : cut).replace(/\s+$/u, "")
    }
    return "/btw \n" + body
  }

  // ---------- menções @ (duplica src/core/mentions.ts: JS puro sem imports) ----------
  const MENTION_DEBOUNCE_MS = 150
  const MENTION_MAX_RESULTS = 20
  function mentionAtCursor(text, caret) {
    const at = Math.max(0, Math.min(caret, text.length))
    let i = at - 1
    while (i >= 0 && !/\s/.test(text[i]) && text[i] !== "@") i--
    if (i < 0 || text[i] !== "@") return undefined
    if (i > 0 && /[\w.@\/\\-]/.test(text[i - 1])) return undefined
    let end = at
    while (end < text.length && !/\s/.test(text[end])) end++
    return { start: i, end, query: text.slice(i + 1, at) }
  }
  function removeMentionFragment(text, fragment) {
    const before = text.slice(0, fragment.start)
    let after = text.slice(fragment.end)
    if (after.startsWith(" ") && (before.endsWith(" ") || before === "")) after = after.slice(1)
    return before + after
  }
  // Menções ricas (T58; duplica src/core/mentions.ts): classificação da
  // query e ícones de categoria — a extensão é a autoridade (resolve,
  // valida e anexa); aqui só se mostra e se escolhe. `@url:<https URL>`
  // fecha com Espaço/Enter e anexa por `addUrlChip`, sem consulta.
  function foldMentionQueryJs(q) {
    return String(q || "")
      .trim()
      .normalize("NFD")
      .replace(/[̀-ͯ]/g, "")
      .toLowerCase()
  }
  function parseMentionQueryJs(raw) {
    const text = typeof raw === "string" ? raw : ""
    const folded = foldMentionQueryJs(text)
    if (folded === "terminal") return { kind: "terminal" }
    if (folded === "problemas") return { kind: "problems", scope: "active" }
    if (folded === "problemas:todos") return { kind: "problems", scope: "workspace" }
    // T68: `@browser` (imediato, duplica src/core/browser.ts) e
    // `@browser:<https URL>` (fecha com Espaço/Enter, sem consulta:
    // `addBrowserUrlChip` valida e pede o estado do MCP na extensão).
    if (folded === "browser") return { kind: "browser" }
    if (folded.startsWith("browser:")) {
      const url = text.slice(text.indexOf(":") + 1).trim()
      if (/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(url)) return { kind: "browserUrl", url }
    }
    if (folded.startsWith("url:")) {
      const url = text.slice(text.indexOf(":") + 1).trim()
      if (/^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(url)) return { kind: "url", url }
    }
    return { kind: "search" }
  }
  function mentionKindIconJs(kind) {
    if (kind === "folder") return "🗂"
    if (kind === "symbol") return "ƒ"
    if (kind === "terminal") return ">_"
    if (kind === "problems" || kind === "problemsAll") return "⚠"
    if (kind === "url") return "🔗"
    if (kind === "browser") return "🌐"
    return "📄"
  }
  function chipIconJs(kind) {
    if (kind === "folder") return "🗂"
    if (kind === "symbol") return "ƒ"
    if (kind === "terminal") return ">_"
    if (kind === "problems") return "⚠"
    if (kind === "url") return "🔗"
    if (kind === "browser") return "🌐"
    if (kind === "image") return "🖼"
    if (kind === "selection") return "✂"
    return "📄"
  }

  // ---------- modos de permissão (duplica src/core/permissions.ts: JS puro sem imports) ----------
  // A decisão de auto-aprovação (`autoReply`) vive na extensão; aqui só o ciclo
  // do Shift+Tab e os rótulos do seletor, para a vista mostrar o mesmo modo.
  const PERMISSION_MODES = [
    { id: "ask", label: "Perguntar" },
    { id: "acceptEdits", label: "Aceitar edições" },
    { id: "auto", label: "Automático" },
    { id: "plan", label: "Plan" },
  ]
  function isPermissionMode(mode) {
    return PERMISSION_MODES.some((m) => m.id === mode)
  }
  function nextPermissionMode(mode) {
    if (mode === "ask") return "acceptEdits"
    if (mode === "acceptEdits") return "auto"
    if (mode === "auto") return "plan"
    return "ask"
  }
  // Ícone da pílula do modo no compositor (T35): um glifo por modo, com o
  // nome ao lado — as cores vêm todas das variáveis do tema.
  const PERMISSION_MODE_ICONS = { ask: "?", acceptEdits: "✓", auto: "⚡", plan: "◐" }
  function permissionModeLabel(mode) {
    const found = PERMISSION_MODES.find((m) => m.id === mode)
    return found ? found.label : "Perguntar"
  }

  // ---------- barra do compositor (T35) ----------
  // Duplica src/core/composerBar.ts (JS puro sem imports): tempo decorrido,
  // lista/contagem de subagentes a correr e rótulos da pílula do modelo.
  function composerValidStart(v) {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined
  }
  function fmtSessionElapsed(startedAt, now) {
    const start = composerValidStart(startedAt)
    if (start === undefined) return ""
    const at = typeof now === "number" && Number.isFinite(now) ? now : start
    const minutes = Math.max(0, Math.floor((at - start) / 60000))
    const hours = Math.floor(minutes / 60)
    const rest = minutes % 60
    if (hours === 0) return minutes + "m"
    return rest === 0 ? hours + "h" : hours + "h" + String(rest).padStart(2, "0") + "m"
  }
  function shortModelName(modelID) {
    if (typeof modelID !== "string") return ""
    const trimmed = modelID.trim()
    if (!trimmed) return ""
    const slash = trimmed.indexOf("/")
    return slash > 0 ? trimmed.slice(slash + 1).trim() : trimmed
  }
  // Esforço (T41): cópias mínimas de `core/effort.ts` para pintar a pílula —
  // a extensão é a autoridade (valida, guarda por modelo e confirma com
  // `effortChanged`); aqui só se lê o mapa por modelo e as variantes que a
  // lista de modelos já traz.
  // Com o prefixo "Esforço:" na pílula, o rótulo é só a variante (ou "Padrão").
  function effortPillLabelJs(variant) {
    if (typeof variant !== "string") return "Padrão"
    const trimmed = variant.trim().replace(/\s+/g, " ")
    return trimmed || "Padrão"
  }
  // Escala conhecida do esforço (espelho de `orderVariants` em
  // `core/effort.ts`): conhecidos por esta escala, desconhecidos depois
  // mantendo a ordem com que vieram; o `Padrão` fica à parte, primeiro.
  const EFFORT_ORDER_JS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]
  function effortVariantsForJs(modelID) {
    const option = S.models.find((o) => o && o.modelID === modelID)
    if (!option || !Array.isArray(option.variants)) return []
    const out = []
    for (const v of option.variants) {
      if (typeof v !== "string") continue
      const clean = v.trim().replace(/\s+/g, " ")
      if (clean && !out.includes(clean)) out.push(clean)
    }
    const rank = (name) => {
      const idx = EFFORT_ORDER_JS.indexOf(name.toLowerCase())
      return idx >= 0 ? idx : EFFORT_ORDER_JS.length
    }
    return out
      .map((name, index) => ({ name, index }))
      .sort((a, b) => rank(a.name) - rank(b.name) || a.index - b.index)
      .map((entry) => entry.name)
  }
  function currentEffortVariantJs() {
    const wanted = S.effortByModel[S.model]
    if (typeof wanted !== "string" || !wanted.trim()) return undefined
    return effortVariantsForJs(S.model).includes(wanted) ? wanted : undefined
  }
  function composerCleanTitle(v) {
    if (typeof v !== "string") return undefined
    const cleaned = v.trim().replace(/\s+/g, " ")
    if (!cleaned) return undefined
    return cleaned.length > 120 ? cleaned.slice(0, 120) + "…" : cleaned
  }
  // Estado efetivo de uma tool task: o do snapshot do subagente quando
  // existe (já resolvido pela extensão), senão o da própria part.
  function composerTaskStatus(part) {
    const fromSub = part && part.subagent ? part.subagent.status : undefined
    const status = ["pending", "running", "completed", "error"].includes(fromSub) ? fromSub : part && part.status
    return ["pending", "running", "completed", "error"].includes(status) ? status : "pending"
  }
  function composerSubagentEntries() {
    const out = []
    for (const entry of S.parts.values()) {
      const part = entry && entry.part
      if (!part || part.type !== "tool" || !isTaskToolName(part.tool)) continue
      const status = composerTaskStatus(part)
      const entryOut = {
        partID: part.id,
        title: composerCleanTitle(part.subagent && part.subagent.title) || composerCleanTitle(part.title) || "Subagente",
        status,
        running: status === "running",
      }
      // Sessão filha (T44): é o `session` do "Ver no trace" da lista.
      const childID = part.subagent && typeof part.subagent.sessionID === "string" ? part.subagent.sessionID.trim() : ""
      if (childID) entryOut.sessionID = childID
      out.push(entryOut)
    }
    return out
  }
  // Rótulo da pílula de agentes (revisão visual T35): singular com 1 a correr.
  function composerSubagentsLabel(running) {
    const n = typeof running === "number" && Number.isFinite(running) && running > 0 ? Math.floor(running) : 0
    return n === 1 ? "1 subagente" : n + " subagentes"
  }
  // T63: cópia mínima de src/core/tasks.ts para a pílula "N tarefas" — a
  // derivação e a validação vivem na extensão; aqui só se pinta o rótulo.
  function tasksPillLabelJs(count) {
    const n = typeof count === "number" && Number.isFinite(count) && count > 0 ? Math.floor(count) : 0
    if (n === 0) return ""
    return n === 1 ? "1 tarefa" : n + " tarefas"
  }
  function formatTaskElapsedJs(ms) {
    const total = typeof ms === "number" && Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0
    if (total < 60) return total + " s"
    const minutes = Math.floor(total / 60)
    const seconds = total % 60
    if (minutes < 60) return minutes + " min " + String(seconds).padStart(2, "0") + " s"
    const hours = Math.floor(minutes / 60)
    return hours + " h " + String(minutes % 60).padStart(2, "0") + " min"
  }
  // Grafo do projeto (T45): cópia mínima de `core/graph.ts` para pintar a
  // pílula — a extensão é a autoridade (estado, idade e rótulo já vêm em
  // `graphChanged`); aqui só se recalcula a idade a cada minuto a partir
  // do `builtAt`/`now` enviados.
  function graphValidEpoch(v) {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined
  }
  function graphAgeJs(mtime, now) {
    const at = graphValidEpoch(mtime)
    if (at === undefined) return ""
    const current = graphValidEpoch(now) ?? at
    const seconds = Math.max(0, Math.floor((current - at) / 1000))
    if (seconds < 60) return "agora"
    const minutes = Math.floor(seconds / 60)
    if (minutes < 60) return "há " + minutes + " min"
    const hours = Math.floor(minutes / 60)
    if (hours < 24) return "há " + hours + " h"
    return "há " + Math.floor(hours / 24) + " d"
  }
  function graphPillLabelJs(graph, now) {
    if (!graph || graph.status === "missing") return "Grafo: não gerado"
    if (graph.status === "stale") return "Grafo: desatualizado"
    const age = graphAgeJs(graph.builtAt, now)
    return age ? "Grafo: " + age : "Grafo"
  }

  // Pílula MCP (T53): espelha `mcpProblemSummary` de src/core/mcp.ts (JS
  // puro sem imports) a partir dos servidores já convertidos — o resumo
  // chega pronto da extensão e aqui só se esconde a pílula sem problemas.
  function mcpSummaryJs(servers) {
    if (!Array.isArray(servers) || servers.length === 0) return null
    let failed = 0
    let needsAuth = 0
    for (const s of servers) {
      if (!s) continue
      if (s.status === "failed" || s.status === "needs_client_registration") failed++
      else if (s.status === "needs_auth") needsAuth++
    }
    if (failed === 0 && needsAuth === 0) return null
    const bits = []
    if (failed > 0) bits.push(failed === 1 ? "1 com erro" : failed + " com erro")
    if (needsAuth > 0)
      bits.push(needsAuth === 1 ? "1 precisa de autenticação" : needsAuth + " precisam de autenticação")
    return { failed, needsAuth, label: "MCP: " + bits.join(" · ") }
  }

  // ---------- tools compactas (T36) ----------
  // Duplica src/core/toolSummary.ts (JS puro sem imports): verbo e argumento
  // curto, resumo recolhido, agrupamento de leituras e totais por turno.
  const TOOL_VERBS = {
    read: "Read",
    bash: "Bash",
    edit: "Edit",
    write: "Write",
    patch: "Patch",
    apply_patch: "Patch",
    applypatch: "Patch",
    multiedit: "Edit",
    glob: "Glob",
    grep: "Grep",
    list: "List",
    ls: "List",
    task: "Task",
    skill: "Skill",
    webfetch: "WebFetch",
    websearch: "WebSearch",
    todowrite: "TodoWrite",
    todoread: "TodoRead",
    question: "Question",
  }
  const EDIT_TOOL_NAMES = new Set(["edit", "write", "patch", "apply_patch", "applypatch", "multiedit"])
  const READING_TOOL_NAMES = new Set(["read", "glob", "grep", "list"])
  function toolKeyOf(tool) {
    return typeof tool === "string" ? tool.trim().toLowerCase().replace(/[\s-]+/g, "_") : ""
  }
  function isReadingToolName(tool) {
    return typeof tool === "string" && READING_TOOL_NAMES.has(tool.trim().toLowerCase())
  }
  function toolVerbOf(tool) {
    if (typeof tool !== "string" || !tool.trim()) return "Tool"
    const known = TOOL_VERBS[toolKeyOf(tool)]
    if (known) return known
    const trimmed = tool.trim()
    return trimmed.charAt(0).toUpperCase() + trimmed.slice(1)
  }
  function parseToolInputJs(input) {
    if (input && typeof input === "object" && !Array.isArray(input)) return input
    if (typeof input !== "string" || !input.trim()) return undefined
    try {
      const parsed = JSON.parse(input)
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : undefined
    } catch (e) {
      return undefined
    }
  }
  function toolTextField(rec, key) {
    const v = rec ? rec[key] : undefined
    return typeof v === "string" && v !== "" ? v : undefined
  }
  function firstToolText(rec, keys) {
    if (!rec) return undefined
    for (const key of keys) {
      const v = toolTextField(rec, key)
      if (v) return v
    }
    return undefined
  }
  function cleanToolLine(v, max) {
    if (typeof v !== "string") return undefined
    const cleaned = v.trim().replace(/\s+/g, " ")
    if (!cleaned) return undefined
    const limit = typeof max === "number" && max > 0 ? max : 80
    return cleaned.length > limit ? cleaned.slice(0, limit) + "…" : cleaned
  }
  function firstToolLine(v) {
    if (typeof v !== "string") return undefined
    for (const line of v.split(/\r\n|\r|\n/)) {
      const trimmed = line.trim()
      if (trimmed) return trimmed
    }
    return undefined
  }
  function fileRefFromTextJs(text) {
    if (typeof text !== "string") return undefined
    for (const raw of text.split(/\s+/)) {
      const token = raw.replace(/^[@`"'([{<]+/, "").replace(/[`"'()[\]{}<>.,;]+$/, "")
      if (!token || token.includes("://")) continue
      const suffix = /(:\d+(?:-\d+)?(?::\d+)?|#L\d+(?:-\d+)?)$/.exec(token)
      const bare = suffix ? token.slice(0, token.length - suffix[0].length) : token
      const sep = Math.max(bare.lastIndexOf("/"), bare.lastIndexOf("\\"))
      const base = sep >= 0 ? bare.slice(sep + 1) : bare
      const dot = base.lastIndexOf(".")
      if (dot <= 0) continue
      if (/^[A-Za-z][\w]{0,9}$/.test(base.slice(dot + 1))) return token
    }
    return undefined
  }
  function toolFileArgument(rec, title) {
    const fromInput = firstToolText(rec, ["filePath", "filepath", "file_path", "path", "file", "filename", "fileName"])
    if (fromInput) return cleanToolLine(fromInput, 100000) || fromInput.trim()
    const fromTitle = fileRefFromTextJs(title)
    if (fromTitle) return fromTitle
    return cleanToolLine(title)
  }
  function quoteToolPattern(pattern) {
    const trimmed = String(pattern || "").trim()
    if (!trimmed) return ""
    if (
      trimmed.length >= 2 &&
      ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'")))
    ) {
      return trimmed
    }
    return trimmed.includes('"') ? trimmed : '"' + trimmed + '"'
  }
  function toolTaskPieces(part, rec, durationMs) {
    const sub = part && part.subagent && typeof part.subagent === "object" ? part.subagent : undefined
    const title =
      cleanToolLine(sub && sub.title) ||
      cleanToolLine(part.title) ||
      cleanToolLine(firstToolText(rec, ["description", "title"])) ||
      "Subagente"
    const pieces = [{ text: title }]
    const agent =
      cleanToolLine(firstToolText(rec, ["subagent_type", "subagentType", "agent_type", "agentType", "agent", "subagent"]), 40) ||
      cleanToolLine(sub ? toolTextField(sub, "agent") : undefined, 40)
    if (agent) pieces.push({ text: agent })
    if (sub && Array.isArray(sub.tools)) {
      pieces.push({ text: sub.tools.length === 1 ? "1 tool" : sub.tools.length + " tools" })
    }
    const duration = formatDurationMsJs(durationMs)
    if (duration) pieces.push({ text: duration, duration: true })
    return pieces
  }
  function toolArgumentOf(part) {
    if (!part || typeof part !== "object") return ""
    const rec = parseToolInputJs(part.input)
    const key = toolKeyOf(part.tool)
    if (isTaskToolName(part.tool)) return toolTaskPieces(part, rec, undefined).map((p) => p.text).join(" · ")
    if (key === "bash") {
      const command = firstToolLine(firstToolText(rec, ["command", "cmd"]))
      return command ? cleanToolLine(command) || command : cleanToolLine(firstToolLine(part.title)) || ""
    }
    if (["read", "edit", "write", "patch", "apply_patch", "applypatch", "multiedit"].includes(key)) {
      return toolFileArgument(rec, part.title) || ""
    }
    if (key === "glob") {
      const pattern = cleanToolLine(firstToolText(rec, ["pattern", "glob"]))
      const where = cleanToolLine(firstToolText(rec, ["path", "dir", "directory"]))
      if (pattern && where && where !== pattern) return pattern + " em " + where
      return pattern || toolFileArgument(rec, part.title) || ""
    }
    if (key === "grep") {
      const pattern = firstToolText(rec, ["pattern", "query", "regex"])
      const where = cleanToolLine(firstToolText(rec, ["path", "dir", "directory", "include"]))
      const quoted = pattern ? quoteToolPattern(pattern) : undefined
      if (quoted && where) return quoted + " em " + where
      return quoted || toolFileArgument(rec, part.title) || ""
    }
    if (key === "list" || key === "ls") {
      const dir = firstToolText(rec, ["path", "dir", "directory", "filepath", "filePath"])
      if (dir) return cleanToolLine(dir, 100000) || dir.trim()
      return fileRefFromTextJs(part.title) || cleanToolLine(part.title) || ""
    }
    if (key === "skill") {
      return cleanToolLine(firstToolText(rec, ["name", "skill", "skillName", "id"])) || cleanToolLine(part.title) || ""
    }
    if (key === "webfetch") {
      return cleanToolLine(firstToolText(rec, ["url", "href"])) || cleanToolLine(firstToolLine(part.title)) || ""
    }
    if (key === "websearch") {
      return cleanToolLine(firstToolText(rec, ["query", "q", "prompt"])) || cleanToolLine(firstToolLine(part.title)) || ""
    }
    if (key === "question") {
      // Duplica o caso `question` de src/core/toolSummary.ts: cabeçalhos, não o JSON.
      const questions = rec ? rec.questions : undefined
      if (Array.isArray(questions)) {
        const headers = questions
          .map((q) => cleanToolLine(firstToolText(q && typeof q === "object" ? q : undefined, ["header", "question"])))
          .filter((t) => t)
        if (headers.length) return headers.join(" · ")
      }
      return cleanToolLine(part.title) || ""
    }
    if (key === "todowrite" || key === "todoread") {
      const todos = rec ? rec.todos : undefined
      if (Array.isArray(todos)) return todos.length === 1 ? "1 tarefa" : todos.length + " tarefas"
      return cleanToolLine(part.title) || ""
    }
    const fromInput =
      toolFileArgument(rec, undefined) ||
      cleanToolLine(firstToolLine(firstToolText(rec, ["command", "cmd"]))) ||
      cleanToolLine(firstToolText(rec, ["pattern", "query", "q", "url", "href", "name"])) ||
      cleanToolLine(firstToolText(rec, ["description"])) ||
      cleanToolLine(firstToolLine(firstToolText(rec, ["prompt"])))
    if (fromInput) return fromInput
    return fileRefFromTextJs(part.title) || cleanToolLine(part.title) || ""
  }
  function diffCountsFromOutputJs(output) {
    if (typeof output !== "string" || !output) return undefined
    const lines = output.split(/\r\n|\r|\n/)
    const looksLikeDiff = lines.some(
      (line) => line.startsWith("@@ ") || line.startsWith("@@ -") || line.startsWith("--- ") || line.startsWith("diff --git "),
    )
    if (!looksLikeDiff) return undefined
    let additions = 0
    let deletions = 0
    for (const line of lines) {
      if (line.startsWith("+") && !line.startsWith("+++")) additions++
      else if (line.startsWith("-") && !line.startsWith("---")) deletions++
    }
    if (additions === 0 && deletions === 0) return undefined
    return { additions, deletions }
  }
  function toolLineData(part, durationMs) {
    if (!part || typeof part !== "object") {
      return { verb: "Tool", argument: "", extra: undefined, label: "Tool", mono: false, isTask: false, taskPieces: undefined }
    }
    const verb = toolVerbOf(part.tool)
    const isTask = isTaskToolName(part.tool)
    let argument
    let taskPieces
    if (isTask) {
      taskPieces = toolTaskPieces(part, parseToolInputJs(part.input), durationMs)
      argument = taskPieces.map((p) => p.text).join(" · ")
    } else {
      argument = toolArgumentOf(part)
    }
    let extra
    if (!isTask && EDIT_TOOL_NAMES.has(toolKeyOf(part.tool))) {
      // T37: as contagens do `diff` da part ganham às do output (que já
      // não traz o patch); sem diff estruturado vale o output como antes.
      const d = part.diff
      const fromDiff =
        d && typeof d.additions === "number" && typeof d.deletions === "number"
          ? { additions: d.additions, deletions: d.deletions }
          : undefined
      const counts = fromDiff || diffCountsFromOutputJs(part.output)
      if (counts && (counts.additions > 0 || counts.deletions > 0)) {
        extra = "+" + counts.additions + " −" + counts.deletions
      }
    }
    const label = [verb, argument, extra].filter((piece) => piece && piece !== "").join(" ")
    return { verb, argument, extra, label, mono: toolKeyOf(part.tool) === "bash", isTask, taskPieces }
  }
  function toolOutputLines(output) {
    const normalized = output.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
    const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized
    return body === "" ? [] : body.split("\n")
  }
  function countNonEmptyToolLines(output) {
    return toolOutputLines(output).filter((line) => line.trim() !== "").length
  }
  function pluralToolWord(n, singular, pluralForm) {
    return n === 1 ? singular : pluralForm
  }
  function toolResultSummary(part) {
    if (!part || typeof part !== "object") return undefined
    const status = typeof part.status === "string" ? part.status.trim().toLowerCase() : ""
    const output = typeof part.output === "string" ? part.output : undefined
    if (status === "error") {
      const line = cleanToolLine(firstToolLine(output), 80)
      return line ? "⎿ erro: " + line : "⎿ erro"
    }
    if (status !== "completed" || !output || !output.trim()) return undefined
    const key = toolKeyOf(part.tool)
    if (key === "read") {
      const n = toolOutputLines(output).length
      if (n === 0) return undefined
      const plus = output.endsWith("…") ? "+" : ""
      return "⎿ " + n + plus + " " + pluralToolWord(n, "linha", "linhas")
    }
    if (key === "glob") {
      let n
      try {
        const value = JSON.parse(output.trim())
        if (Array.isArray(value)) n = value.length
      } catch (e) {
        // não é JSON: contam-se as linhas não vazias abaixo
      }
      if (n === undefined) {
        const first = firstToolLine(output) || ""
        n = /^(no files?|nenhum ficheiro)/i.test(first) ? 0 : countNonEmptyToolLines(output)
      }
      return n === 0 ? "⎿ 0 ficheiros" : "⎿ " + n + " " + pluralToolWord(n, "ficheiro", "ficheiros")
    }
    if (key === "list" || key === "ls") {
      const n = countNonEmptyToolLines(output)
      return n === 0 ? undefined : "⎿ " + n + " " + pluralToolWord(n, "entrada", "entradas")
    }
    if (key === "grep") {
      const first = firstToolLine(output) || ""
      const announced = /(\d[\d ]*)\s*(matches|match|correspond[êe]ncias?|resultados?)/i.exec(first)
      let n
      if (announced) {
        const parsed = Number.parseInt(announced[1].replace(/\s/g, ""), 10)
        if (Number.isFinite(parsed)) n = parsed
      }
      if (n === undefined) {
        const withLineNumbers = toolOutputLines(output).filter((line) => /:\d+:/.test(line)).length
        n = withLineNumbers > 0 ? withLineNumbers : countNonEmptyToolLines(output)
      }
      return "⎿ " + n + " " + pluralToolWord(n, "correspondência", "correspondências")
    }
    if (EDIT_TOOL_NAMES.has(key) || key === "skill" || key === "task") return undefined
    const line = cleanToolLine(firstToolLine(output), 80)
    if (!line) return undefined
    if (key !== "bash" && (line.startsWith("{") || line.startsWith("["))) return undefined
    return "⎿ " + line
  }
  function readingGroupLabelJs(parts) {
    if (!Array.isArray(parts) || parts.length < 2) return undefined
    if (parts.some((part) => !part || !isReadingToolName(part.tool) || (part.type !== undefined && part.type !== "tool"))) {
      return undefined
    }
    const counts = { read: 0, grep: 0, glob: 0, list: 0 }
    for (const part of parts) {
      const key = typeof part.tool === "string" ? part.tool.trim().toLowerCase() : ""
      if (key === "ls") counts.list++
      else if (counts[key] !== undefined) counts[key]++
    }
    const bits = []
    if (counts.read > 0) bits.push("Leu " + counts.read + " " + pluralToolWord(counts.read, "ficheiro", "ficheiros"))
    if (counts.grep > 0) bits.push("pesquisou " + counts.grep + " " + pluralToolWord(counts.grep, "padrão", "padrões"))
    if (counts.glob > 0) bits.push("encontrou " + counts.glob + " " + pluralToolWord(counts.glob, "ficheiro", "ficheiros"))
    if (counts.list > 0) bits.push("listou " + counts.list + " " + pluralToolWord(counts.list, "pasta", "pastas"))
    return bits.length ? bits.join(", ") : undefined
  }
  function readingGroupStatusJs(parts) {
    let sawRunning = false
    let sawPending = false
    for (const part of parts) {
      const status = part && typeof part.status === "string" ? part.status.trim().toLowerCase() : ""
      if (status === "error") return "error"
      if (status === "running") sawRunning = true
      else if (status !== "completed") sawPending = true
    }
    if (sawRunning) return "running"
    if (sawPending) return "pending"
    return "completed"
  }
  function validToolStatus(status) {
    return ["pending", "running", "completed", "error"].includes(status) ? status : "pending"
  }
  function countFieldJs(v) {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0
  }
  function costFieldJs(v) {
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0
  }
  function formatScaledJs(n, divisor, suffix) {
    const tenths = Math.round(n / (divisor / 10))
    const whole = Math.floor(tenths / 10)
    const dec = tenths % 10
    return dec === 0 ? String(whole) + suffix : String(whole) + "," + dec + suffix
  }
  function formatCompactTokensJs(value) {
    const n = countFieldJs(value)
    if (n < 1000) return String(n)
    if (n < 1000000) {
      const text = formatScaledJs(n, 1000, "k")
      return text === "1000k" ? "1M" : text
    }
    return formatScaledJs(n, 1000000, "M")
  }
  function formatTurnCostJs(value) {
    return "$" + costFieldJs(value).toFixed(2).replace(".", ",")
  }
  function formatDurationMsJs(value) {
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined
    const totalSeconds = Math.floor(value / 1000)
    if (totalSeconds < 60) return String(totalSeconds) + "s"
    const minutes = Math.floor(totalSeconds / 60)
    if (minutes < 60) return String(minutes) + "m" + String(totalSeconds % 60).padStart(2, "0") + "s"
    return String(Math.floor(minutes / 60)) + "h" + String(minutes % 60).padStart(2, "0") + "m"
  }
  function cleanStepFinishJs(part) {
    if (!part || typeof part !== "object" || part.type !== "step-finish") return undefined
    const tokens = part.tokens && typeof part.tokens === "object" ? part.tokens : undefined
    const cache = tokens && tokens.cache && typeof tokens.cache === "object" ? tokens.cache : undefined
    const cacheRead = tokens && tokens.cacheRead !== undefined ? countFieldJs(tokens.cacheRead) : countFieldJs(cache && cache.read)
    const cacheWrite =
      tokens && tokens.cacheWrite !== undefined ? countFieldJs(tokens.cacheWrite) : countFieldJs(cache && cache.write)
    return {
      input: countFieldJs(tokens && tokens.input),
      output: countFieldJs(tokens && tokens.output),
      reasoning: countFieldJs(tokens && tokens.reasoning),
      cacheRead,
      cacheWrite,
      cost: costFieldJs(part.cost),
    }
  }
  function dedupeStepFinishesJs(parts) {
    const byID = new Map()
    let anonymous = 0
    for (const part of parts) {
      if (!cleanStepFinishJs(part)) continue
      const id = typeof part.id === "string" && part.id !== "" ? part.id : "__anon_" + anonymous++
      byID.set(id, part)
    }
    return Array.from(byID.values())
  }
  function sumStepFinishesJs(parts) {
    const totals = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 }
    for (const part of dedupeStepFinishesJs(parts)) {
      const clean = cleanStepFinishJs(part)
      if (!clean) continue
      totals.input += clean.input
      totals.output += clean.output
      totals.reasoning += clean.reasoning
      totals.cacheRead += clean.cacheRead
      totals.cacheWrite += clean.cacheWrite
      totals.cost += clean.cost
    }
    totals.cost = Math.round(totals.cost * 1e6) / 1e6
    return totals
  }
  function formatTurnTotalJs(totals, variant) {
    if (!totals || typeof totals !== "object") return ""
    const input = countFieldJs(totals.input)
    const output = countFieldJs(totals.output)
    const cost = costFieldJs(totals.cost)
    if (input === 0 && output === 0 && cost === 0) return ""
    const bits = []
    if (input > 0) bits.push("in " + formatCompactTokensJs(input))
    if (output > 0) bits.push("out " + formatCompactTokensJs(output))
    bits.push(formatTurnCostJs(cost))
    // Variante em que o turno correu (T41), quando conhecida: último bit.
    const cleanVariant = typeof variant === "string" ? variant.trim().replace(/\s+/g, " ") : ""
    if (cleanVariant) bits.push(cleanVariant)
    return bits.join(" · ")
  }
  function stepFinishTitleJs(part) {
    const totals = cleanStepFinishJs(part)
    if (!totals) return ""
    const bits = []
    if (totals.input > 0) bits.push("in " + formatCompactTokensJs(totals.input))
    if (totals.output > 0) bits.push("out " + formatCompactTokensJs(totals.output))
    if (totals.reasoning > 0) bits.push("reasoning " + formatCompactTokensJs(totals.reasoning))
    const cache = totals.cacheRead + totals.cacheWrite
    if (cache > 0) bits.push("cache " + formatCompactTokensJs(cache))
    bits.push(formatTurnCostJs(totals.cost))
    return bits.join(" · ")
  }
  function turnDetailTitleJs(parts) {
    return dedupeStepFinishesJs(parts)
      .map((part) => stepFinishTitleJs(part))
      .filter((line) => line !== "")
      .join("\n")
  }
  function toolDurationMs(partID) {
    const start = S.toolFirstSeen.get(partID)
    if (start === undefined) return undefined
    const end = S.toolFinishedAt.get(partID)
    return (end !== undefined ? end : Date.now()) - start
  }
  // A duração da linha `task` a correr actualiza-se ao segundo sem
  // re-renderizar a conversa toda: só o texto do span da duração muda.
  // T63: a mesma cadência repinta o tempo decorrido da pílula "N tarefas"
  // (só textos, sem re-renderizar a barra).
  function tickToolDurations() {
    for (const entry of S.parts.values()) {
      const part = entry && entry.part
      if (!part || part.type !== "tool" || !isTaskToolName(part.tool)) continue
      if (composerTaskStatus(part) !== "running") continue
      const label = formatDurationMsJs(toolDurationMs(part.id))
      if (!label) continue
      const span = entry.el.querySelector ? entry.el.querySelector(".tool-duration") : null
      if (span && span.textContent !== label) span.textContent = label
    }
    updateTasksElapsed()
  }
  // Tempo decorrido de cada tarefa na pílula (T63): recalcula os textos
  // a partir de `startedAt` da snapshot da extensão, sem re-renderizar.
  function updateTasksElapsed() {
    const tasks = Array.isArray(S.runningTasks) ? S.runningTasks : []
    if (!tasks.length) return
    const now = Date.now()
    const bits = []
    for (const t of tasks) {
      if (!t || typeof t.startedAt !== "number" || !Number.isFinite(t.startedAt)) continue
      bits.push(formatTaskElapsedJs(now - t.startedAt))
    }
    if (!bits.length) return
    tasksPill.title = tasksPillLabelJs(tasks.length) + " em execução (" + bits.join(", ") + "). Ver tarefas"
  }

  // ---------- markdown seguro ----------
  // Referência a ficheiro no texto: caminho com / ou \ e extensão (src/a.ts,
  // C:\proj\a.ts, /abs/a.ts), nome solto com extensão (a.ts), @ inicial
  // opcional e sufixo :42, :10-20, :42:5 (coluna), #L10 ou #L10-20. O carácter anterior não
  // pode fazer parte de outra palavra, caminho ou email.
  // A regex só apanha candidatas; quem decide se é mesmo ficheiro é
  // isFileReference: com separador continua como antes, mas um nome solto
  // (Node.js, opencode.ai, e.g.ts, um package.json no meio da frase) só
  // conta com extensão desta lista E sufixo de linha OU dentro de crases.
  // Esta regra está duplicada de src/core/links.ts (JS puro sem imports).
  const FILE_EXTENSIONS = new Set([
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "json", "jsonc", "md", "css", "scss", "html",
    "py", "ps1", "sh", "yaml", "yml", "toml", "txt", "go", "rs", "java", "cs", "c", "cpp",
    "h", "sql", "xml", "env", "lock",
  ])
  function isFileReference(ref, inBackticks) {
    let code = !!inBackticks
    let trimmed = String(ref || "").trim()
    if (trimmed.length >= 2 && trimmed[0] === "`" && trimmed[trimmed.length - 1] === "`") {
      trimmed = trimmed.slice(1, -1).trim()
      code = true
    }
    trimmed = trimmed.replace(/^@/, "")
    if (!trimmed || trimmed.includes("://")) return false
    const m = /^(.*?)(#L\d+(?:-\d+)?|:\d+(?:-\d+)?(?::\d+)?)?$/.exec(trimmed)
    const bare = m ? m[1] : trimmed
    const hasLineSuffix = !!m && m[2] !== undefined
    if (!bare) return false
    const sep = Math.max(bare.lastIndexOf("/"), bare.lastIndexOf("\\"))
    if (sep >= 0) {
      const base = bare.slice(sep + 1)
      return base !== "" && /\.[A-Za-z]\w{0,9}$/.test(base)
    }
    const dot = bare.lastIndexOf(".")
    if (dot < 0) return false
    if (!FILE_EXTENSIONS.has(bare.slice(dot + 1).toLowerCase())) return false
    return hasLineSuffix || code
  }
  const FILE_REF_RE =
    /(^|[^\w@\/\\.\-~])((?:@?(?:[A-Za-z]:)?[\/\\]?(?:[\w.~\-\/\\]+[\/\\])+[\w.~\-\/\\]+\.[A-Za-z]\w{0,9}|@?(?:\.[\w~\-]+(?:\.[\w~\-]+)*|[\w~\-]+(?:\.[\w~\-]+)*\.[A-Za-z]\w{0,9}))(?::\d+(?:-\d+)?(?::\d+)?|#L\d+(?:-\d+)?)?)/g
  function inline(raw) {
    let s = esc(raw)
    const codes = []
    const links = []
    s = s.replace(/`([^`\n]+)`/g, (_, c) => {
      codes.push(c)
      return "\u0000" + (codes.length - 1) + "\u0000"
    })
    // URLs e ficheiros ficam guardados como placeholders até ao fim, para
    // as regexes seguintes não mexerem no HTML já gerado nem nos atributos.
    s = s.replace(/https?:\/\/[^\s<]+/g, (u) => {
      let url = u
      let suffix = ""
      while (url) {
        const last = url[url.length - 1]
        if (".,;:!?".includes(last)) {
          suffix = last + suffix
          url = url.slice(0, -1)
          continue
        }
        // Fecha-parênteses a mais (ex.: "(ver https://…)") não é do URL;
        // balanceados, como em foo_(bar), ficam.
        if (last === ")" && url.split(")").length > url.split("(").length) {
          suffix = last + suffix
          url = url.slice(0, -1)
          continue
        }
        break
      }
      if (url === "http://" || url === "https://") return u
      links.push('<button type="button" class="link external-link" data-url="' + url + '">' + url + "</button>")
      return "\u0001" + (links.length - 1) + "\u0001" + suffix
    })
    s = s.replace(FILE_REF_RE, (_, pre, ref) => {
      if (!isFileReference(ref, false)) return pre + ref
      links.push('<button type="button" class="file-link file-ref" data-path="' + ref + '">' + ref + "</button>")
      return pre + "\u0001" + (links.length - 1) + "\u0001"
    })
    s = s.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>")
    s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>")
    s = s.replace(/\u0001(\d+)\u0001/g, (_, i) => links[+i])
    s = s.replace(/\u0000(\d+)\u0000/g, (_, i) => {
      const c = codes[+i]
      // Código que é só uma referência a ficheiro (ex.: `src/a.ts:42`) também
      // fica clicável, sem sair do <code>. As regexes com /g guardam estado em
      // lastIndex, por isso é reposto a 0 à volta do exec.
      FILE_REF_RE.lastIndex = 0
      const m = FILE_REF_RE.exec(" " + c + " ")
      FILE_REF_RE.lastIndex = 0
      if (m && m[2] === c.trim() && isFileReference(c.trim(), true)) {
        return '<code><button type="button" class="file-link file-ref" data-path="' + c.trim() + '">' + c.trim() + "</button></code>"
      }
      return "<code>" + c + "</code>"
    })
    return s
  }

  // ---------- acções dos blocos de código (T24) ----------
  // Duplica src/core/codeBlocks.ts (JS puro sem imports): decide que
  // botões cada bloco mostra — "Aplicar ao ficheiro" só com caminho na
  // info string ou na linha de cima, "Correr no terminal" só em
  // bash/sh/powershell/ps1/cmd. A extensão volta a validar tudo.
  const SHELL_LANGUAGES = new Set(["bash", "sh", "powershell", "ps1", "cmd"])
  function codeBlockExtensionOf(name) {
    const base = name.slice(Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1)
    const dot = base.lastIndexOf(".")
    if (dot < 0) return ""
    const ext = base.slice(dot + 1)
    return /^[A-Za-z][\w]{0,9}$/.test(ext) ? ext.toLowerCase() : ""
  }
  function codeBlockLanguage(info) {
    const text = String(info || "").trim()
    if (!text) return ""
    const first = text.split(/\s+/)[0].replace(/^[`"'*]+|[`"'*:]+$/g, "").toLowerCase()
    if (!first) return ""
    if (first.includes("/") || first.includes("\\") || codeBlockExtensionOf(first)) {
      return codeBlockExtensionOf(first) || first
    }
    return first
  }
  function cleanCodeCandidate(raw) {
    let token = String(raw || "").trim()
    if (!token) return null
    const wrapped =
      (token.startsWith("`") && token.endsWith("`") && token.length >= 2) ||
      (token.startsWith("**") && token.endsWith("**") && token.length >= 4) ||
      (token.startsWith("__") && token.endsWith("__") && token.length >= 4)
    token = token.replace(/[.,;:!?)\]}]+$/, "")
    token = token.replace(/^(?:\*\*|__)+/, "").replace(/(?:\*\*|__)+$/, "")
    token = token.replace(/^[`"'@#>*+\-–—]+/, "").replace(/[`"']+$/, "")
    token = token.replace(/[.,;:!?)\]}]+$/, "")
    if (token.startsWith("title=")) token = token.slice("title=".length).replace(/^["']|["']$/g, "")
    if (!token) return null
    const hadLineSuffix = /#L\d/i.test(token) || /:\d+(?:-\d+)?(?::\d+)?$/.test(token)
    if (!/^[A-Za-z]:\d+$/.test(token)) {
      token = token.replace(/#L.*$/i, "").replace(/:\d+(?:-\d+)?(?::\d+)?$/, "")
    }
    return token ? { value: token, wrapped, hadLineSuffix } : null
  }
  function codeHasExtension(candidate) {
    const base = candidate.slice(Math.max(candidate.lastIndexOf("/"), candidate.lastIndexOf("\\")) + 1)
    const dot = base.lastIndexOf(".")
    return dot > 0 && /^[A-Za-z][\w]{0,9}$/.test(base.slice(dot + 1))
  }
  function isCodePathCandidate(candidate, bareOk) {
    if (!candidate || candidate.includes("://") || /\s/.test(candidate)) return false
    if (candidate.startsWith("-")) return false
    const sepCount = (candidate.match(/[/\\]/g) || []).length
    if (sepCount > 0) {
      const base = candidate.slice(Math.max(candidate.lastIndexOf("/"), candidate.lastIndexOf("\\")) + 1)
      if (!base) return false
      if (codeHasExtension(candidate)) return true
      return (
        sepCount >= 2 ||
        candidate.startsWith("/") ||
        candidate.startsWith("\\") ||
        candidate.startsWith("./") ||
        candidate.startsWith(".\\") ||
        candidate.startsWith("../") ||
        candidate.startsWith("..\\") ||
        /^[A-Za-z]:[/\\]/.test(candidate)
      )
    }
    return !!bareOk && codeHasExtension(candidate)
  }
  function filePathFromInfoString(info) {
    const text = String(info || "").trim()
    if (!text) return undefined
    for (const raw of text.split(/\s+/)) {
      const candidate = cleanCodeCandidate(raw)
      if (candidate && isCodePathCandidate(candidate.value, true)) return candidate.value
    }
    return undefined
  }
  function filePathFromPrecedingLine(line) {
    const text = String(line || "").trim()
    if (!text) return undefined
    const raws = text.split(/\s+/)
    const loneLine = raws.length === 1
    for (let i = raws.length - 1; i >= 0; i--) {
      const candidate = cleanCodeCandidate(raws[i])
      if (!candidate) continue
      const bareOk = candidate.wrapped || candidate.hadLineSuffix || loneLine
      if (isCodePathCandidate(candidate.value, bareOk)) return candidate.value
    }
    return undefined
  }
  function planCodeBlock(info, precedingLine) {
    const language = codeBlockLanguage(info)
    return {
      language,
      shell: SHELL_LANGUAGES.has(language),
      file: filePathFromInfoString(info) || filePathFromPrecedingLine(precedingLine),
    }
  }

  function renderMarkdown(container, text) {
    const out = []
    const lines = text.split("\n")
    let i = 0
    let para = []
    let list = null // { tag, items }
    const flushPara = () => {
      if (para.length) out.push("<p>" + inline(para.join("\n")).replace(/\n/g, "<br>") + "</p>")
      para = []
    }
    const flushList = () => {
      if (list) {
        out.push("<" + list.tag + ">" + list.items.map((x) => "<li>" + inline(x) + "</li>").join("") + "</" + list.tag + ">")
      }
      list = null
    }
    while (i < lines.length) {
      const line = lines[i]
      const fence = /^\s*```\s*(.*?)\s*$/.exec(line)
      if (fence) {
        flushPara()
        flushList()
        const info = fence[1] || ""
        // A linha de cima da cerca (antes de i avançar) pode trazer o
        // caminho para o "Aplicar ao ficheiro" (T24).
        const prevLine = i > 0 ? lines[i - 1] : undefined
        const code = []
        i++
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++])
        i++ // fecha a cerca (ou fim do texto em streaming)
        const plan = planCodeBlock(info, prevLine)
        const langLabel = info.trim() ? info.trim().split(/\s+/)[0] : "código"
        const langAttr = esc(plan.language)
        let actions =
          '<button type="button" class="code-action copy" data-action="copy">Copiar</button>' +
          '<button type="button" class="code-action" data-action="insertCodeBlock" data-language="' +
          langAttr +
          '">Inserir no cursor</button>'
        if (plan.file) {
          actions +=
            '<button type="button" class="code-action" data-action="applyCodeBlock" data-language="' +
            langAttr +
            '" data-file="' +
            esc(plan.file) +
            '">Aplicar ao ficheiro</button>'
        }
        if (plan.shell) {
          actions +=
            '<button type="button" class="code-action" data-action="runCodeBlock" data-language="' +
            langAttr +
            '">Correr no terminal</button>'
        }
        out.push(
          '<div class="codeblock"><div class="codehead"><span class="lang">' +
            esc(langLabel) +
            '</span><span class="code-actions">' +
            actions +
            "</span></div><pre><code>" +
            esc(code.join("\n")) +
            "</code></pre></div>",
        )
        continue
      }
      const hd = /^(#{1,3})\s+(.*)$/.exec(line)
      const ul = /^\s*[-*+]\s+(.*)$/.exec(line)
      const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line)
      if (hd) {
        flushPara()
        flushList()
        out.push("<h" + (hd[1].length + 2) + ">" + inline(hd[2]) + "</h" + (hd[1].length + 2) + ">")
      } else if (ul || ol) {
        flushPara()
        const tag = ul ? "ul" : "ol"
        if (list && list.tag !== tag) flushList()
        if (!list) list = { tag, items: [] }
        list.items.push((ul || ol)[1])
      } else if (!line.trim()) {
        flushPara()
        flushList()
      } else {
        flushList()
        para.push(line)
      }
      i++
    }
    flushPara()
    flushList()
    container.innerHTML = out.join("") // conteúdo já escapado
  }

  // ---------- procura na conversa (T49) ----------
  // Cópia reduzida de `src/core/find.ts` (o webview é JS puro sem imports):
  // `findMatchesJs` devolve intervalos `[start, end)` por texto; o resto
  // (varrer os nós de texto do transcript, partir nós com `<mark>`,
  // expandir colapsados, saltar entre prompts/blocos) vive aqui por cima.
  // Manter as duas cópias consistentes, como as outras duplas do núcleo.
  function findWordChar(ch) {
    return /[\p{L}\p{N}_]/u.test(ch)
  }
  function findIsWholeWord(text, start, end) {
    if (start > 0 && findWordChar(text[start - 1])) return false
    if (end < text.length && findWordChar(text[end])) return false
    return true
  }
  function findMatchesJs(texts, query, opts) {
    const o = opts || {}
    const caseSensitive = o.caseSensitive === true
    const wholeWord = o.wholeWord === true
    const regex = o.regex === true
    if (typeof query !== "string") return { matches: [] }
    if (!regex && query.trim() === "") return { matches: [] }
    if (regex && query === "") return { matches: [] }
    const matches = []
    if (regex) {
      let re
      try {
        re = new RegExp(query, caseSensitive ? "g" : "gi")
      } catch (e) {
        return { matches: [], hint: "Expressão regular inválida." }
      }
      texts.forEach((raw, index) => {
        if (typeof raw !== "string" || raw === "") return
        re.lastIndex = 0
        let m
        while ((m = re.exec(raw)) !== null) {
          const start = m.index
          const end = start + m[0].length
          if (end > start && (!wholeWord || findIsWholeWord(raw, start, end))) {
            matches.push({ index, start, end })
          }
          if (m[0].length === 0) re.lastIndex++
        }
      })
      return { matches }
    }
    const needle = caseSensitive ? query : query.toLowerCase()
    texts.forEach((raw, index) => {
      if (typeof raw !== "string" || raw === "") return
      const hay = caseSensitive ? raw : raw.toLowerCase()
      let from = 0
      while (from < hay.length) {
        const at = hay.indexOf(needle, from)
        if (at < 0) break
        if (!wholeWord || findIsWholeWord(raw, at, at + needle.length)) {
          matches.push({ index, start: at, end: at + needle.length })
        }
        from = at + needle.length
      }
    })
    return { matches }
  }
  function findNextIndexJs(current, total) {
    if (!Number.isFinite(total) || total <= 0) return -1
    const cur = Number.isFinite(current) ? Math.floor(current) : -1
    return cur < 0 ? 0 : (cur + 1) % total
  }
  function findPrevIndexJs(current, total) {
    if (!Number.isFinite(total) || total <= 0) return -1
    const cur = Number.isFinite(current) ? Math.floor(current) : -1
    return cur <= 0 ? total - 1 : cur - 1
  }
  function findCounterJs(current, total) {
    const t = Number.isFinite(total) && total > 0 ? Math.floor(total) : 0
    if (t === 0) return "0 de 0"
    const c = Number.isFinite(current) ? Math.floor(current) + 1 : 1
    return Math.min(Math.max(c, 1), t) + " de " + t
  }
  // Saltos entre prompts/blocos (T49): mesma regra de `stepPromptIndex` /
  // `stepCodeBlockIndex` em src/core/find.ts (volta ao início/fim).
  function stepAnchorJs(current, total, dir) {
    if (!Number.isFinite(total) || total <= 0) return -1
    const t = Math.floor(total)
    const cur = Number.isFinite(current) ? Math.floor(current) : -1
    if (dir > 0) return cur < 0 ? 0 : (cur + 1) % t
    return cur <= 0 ? t - 1 : cur - 1
  }

  // ---------- DOM base ----------
  const app = document.getElementById("app")
  app.textContent = ""

  const header = h("div", "header")
  const dot = h("span", "dot starting")
  const statusText = h("span", "status-text", "A iniciar…")
  const statusWrap = h("div", "status")
  statusWrap.append(dot, statusText)
  // Os seletores de modelo e de modo saíram do cabeçalho (T35): vivem agora
  // como pílulas na barra do compositor, por baixo do input — sem duplicar.
  // O toggle Build/Plan também saiu do cabeçalho (revisão visual T35):
  // duplicava o modo Plan da pílula do compositor. O agente continua a
  // seguir o modo em applyMode (plan => plan, sair de plan => build).
  const newBtn = h("button", "icon-btn", "Nova")
  newBtn.type = "button"
  newBtn.title = "Nova sessão"
  newBtn.addEventListener("click", () => {
    stopSpeaking()
    post({ type: "newSession" })
  })
  const sessionsBtn = h("button", "icon-btn", "Sessões")
  sessionsBtn.type = "button"
  sessionsBtn.title = "Sessões"
  sessionsBtn.addEventListener("click", () => post({ type: "listSessions" }))
  const agentsBtn = h("button", "icon-btn", "Agentes")
  agentsBtn.type = "button"
  agentsBtn.title = "Ver agentes (agent-traces)"
  agentsBtn.setAttribute("aria-label", "Ver agentes")
  agentsBtn.addEventListener("click", () => post({ type: "showAgents" }))
  header.append(statusWrap, agentsBtn, sessionsBtn, newBtn)

  // Tokens/custo da sessão no cabeçalho (T15); aos 80% aparece o botão /compact.
  const usageWrap = h("div", "context-usage hidden")
  const usageText = h("span", "context-text")
  const compactBtn = h("button", "btn secondary context-compact hidden", "Compactar (/compact)")
  compactBtn.type = "button"
  compactBtn.title = "Compactar o contexto (/compact)"
  compactBtn.addEventListener("click", () => {
    // Não usa sendSlash: compactar pelo cabeçalho não apaga o rascunho do
    // input. A extensão decide (com o agente ocupado recusa, como um
    // `/compact` escrito à mão).
    post({ type: "slash", name: "compact", args: "", modelID: S.model, agent: S.agent || "build" })
  })
  usageWrap.append(usageText, compactBtn)

  const list = h("div", "messages")
  list.setAttribute("role", "log")
  list.setAttribute("aria-label", "Conversa")
  // Barra de procura na conversa (T49), por cima do input: pesquisa, contador
  // "3 de 12", toggles de caixa/palavra inteira/regex e anterior/seguinte.
  // Tudo texto via textContent; os destaques são <mark> construídos por DOM.
  const findWrap = h("div", "find-bar hidden")
  const findInput = h("input", "find-input")
  findInput.type = "search"
  findInput.placeholder = "Procurar na conversa…"
  findInput.title = "Procurar na conversa (Ctrl+F)"
  findInput.setAttribute("aria-label", "Procurar na conversa")
  const findCounter = h("span", "find-counter", "0 de 0")
  findCounter.setAttribute("aria-live", "polite")
  const findHint = h("span", "find-hint hidden")
  const findCaseBtn = h("button", "find-toggle", "Aa")
  findCaseBtn.type = "button"
  findCaseBtn.title = "Sensível a maiúsculas/minúsculas"
  findCaseBtn.setAttribute("aria-label", "Sensível a maiúsculas/minúsculas")
  findCaseBtn.setAttribute("aria-pressed", "false")
  const findWordBtn = h("button", "find-toggle", "ab")
  findWordBtn.type = "button"
  findWordBtn.title = "Palavra inteira"
  findWordBtn.setAttribute("aria-label", "Palavra inteira")
  findWordBtn.setAttribute("aria-pressed", "false")
  const findRegexBtn = h("button", "find-toggle", ".*")
  findRegexBtn.type = "button"
  findRegexBtn.title = "Expressão regular"
  findRegexBtn.setAttribute("aria-label", "Expressão regular")
  findRegexBtn.setAttribute("aria-pressed", "false")
  const findPrevBtn = h("button", "find-nav", "↑")
  findPrevBtn.type = "button"
  findPrevBtn.title = "Correspondência anterior (Shift+Enter)"
  findPrevBtn.setAttribute("aria-label", "Correspondência anterior")
  const findNextBtn = h("button", "find-nav", "↓")
  findNextBtn.type = "button"
  findNextBtn.title = "Correspondência seguinte (Enter)"
  findNextBtn.setAttribute("aria-label", "Correspondência seguinte")
  const findCloseBtn = h("button", "find-nav", "×")
  findCloseBtn.type = "button"
  findCloseBtn.title = "Fechar (Esc)"
  findCloseBtn.setAttribute("aria-label", "Fechar procura")
  findPrevBtn.addEventListener("click", () => findGo(-1))
  findNextBtn.addEventListener("click", () => findGo(1))
  findCloseBtn.addEventListener("click", () => closeFind())
  findCaseBtn.addEventListener("click", () => {
    S.find.caseSensitive = !S.find.caseSensitive
    findCaseBtn.setAttribute("aria-pressed", String(S.find.caseSensitive))
    findCaseBtn.classList.toggle("on", S.find.caseSensitive)
    runFind()
  })
  findWordBtn.addEventListener("click", () => {
    S.find.wholeWord = !S.find.wholeWord
    findWordBtn.setAttribute("aria-pressed", String(S.find.wholeWord))
    findWordBtn.classList.toggle("on", S.find.wholeWord)
    runFind()
  })
  findRegexBtn.addEventListener("click", () => {
    S.find.regex = !S.find.regex
    findRegexBtn.setAttribute("aria-pressed", String(S.find.regex))
    findRegexBtn.classList.toggle("on", S.find.regex)
    runFind()
  })
  findInput.addEventListener("input", () => {
    S.find.query = findInput.value
    runFind()
  })
  findInput.addEventListener("keydown", (e) => {
    if (e.isComposing) return
    if (e.key === "Enter") {
      e.preventDefault()
      findGo(e.shiftKey ? -1 : 1)
    } else if (e.key === "F3") {
      e.preventDefault()
      findGo(e.shiftKey ? -1 : 1)
    } else if (e.key === "Escape") {
      e.preventDefault()
      closeFind()
    }
  })
  findWrap.append(findInput, findCounter, findHint, findCaseBtn, findWordBtn, findRegexBtn, findPrevBtn, findNextBtn, findCloseBtn)
  // Barra do checkpoint revertido (T17): aparece depois de um revert/undo e
  // o "Refazer" pede `redoRevert` (a extensão confirma antes do unrevert).
  // Barra de revisão do plano (T56): aparece no fim de um turno Plan com
  // texto (`planReview` da extensão, substitui a anterior) e esconde-se
  // sem plano. Os botões são (re)criados em renderPlanReview — o texto do
  // documento nunca vive aqui, só o messageID do turno.
  const planReviewWrap = h("div", "plan-review-bar hidden")
  // T59: cartão da pergunta lateral (/btw) acima do compositor; o corpo
  // re-renderiza com renderMarkdown (como o texto do assistente) e o
  // "Fechar" apaga o fork na extensão (dismissSideQuestion).
  const sideCardWrap = h("div", "side-card hidden")
  sideCardWrap.setAttribute("aria-label", "Pergunta lateral")
  const redoWrap = h("div", "redo-bar hidden")
  const redoText = h("span", "redo-text", "Sessão revertida: há mensagens para refazer.")
  const redoBtn = h("button", "btn secondary redo-btn", "Refazer")
  redoBtn.type = "button"
  redoBtn.title = "Refazer as mensagens revertidas (pede confirmação)"
  redoBtn.addEventListener("click", () => {
    if (!S.canRedo || S.busy) return
    // Leitura (T71): refazer repõe mensagens; pára qualquer leitura.
    stopSpeaking()
    post({ type: "redoRevert" })
  })
  redoWrap.append(redoText, redoBtn)
  const chipsRow = h("div", "chips hidden")
  // Chip esbatido do contexto implícito (T21), por baixo dos chips explícitos.
  const implicitRow = h("div", "chips implicit-row hidden")
  // Ficheiros alterados pela sessão, colapsável, por cima do input (T20).
  const changesWrap = h("div", "changes hidden")
  // Lista de tarefas do agente, colapsável, por cima do input (acima do rodapé).
  const todosWrap = h("div", "todos hidden")
  // Mensagens em fila enquanto o agente está ocupado (T18), por cima do input.
  const queueWrap = h("div", "queue-wrap hidden")
  const slashMenu = h("div", "slash-menu hidden")
  slashMenu.setAttribute("role", "listbox")
  slashMenu.setAttribute("aria-label", "Slash commands")
  const mentionMenu = h("div", "mention-menu hidden")
  mentionMenu.setAttribute("role", "listbox")
  mentionMenu.setAttribute("aria-label", "Ficheiros")
  const footer = h("div", "footer")
  // Chip do modo shell (T48): visível só no modo `!`, por cima do input.
  const shellChip = h("div", "shell-chip hidden")
  const shellChipLabel = h("span", "shell-chip-label", "Shell")
  const shellChipHint = h("span", "shell-chip-hint", "Enter corre o comando; Esc sai do modo")
  shellChip.append(shellChipLabel, shellChipHint)
  const input = h("textarea", "input")
  input.rows = 2
  input.placeholder = "Escreve uma mensagem… (Enter envia ou põe em fila, Shift+Tab muda o modo)"
  input.title = "Enter envia ou põe em fila; Esc pára o agente; ↑ recupera a última mensagem"
  input.setAttribute("aria-label", "Mensagem")
  // Enviar/parar quadrado só com ícone (revisão visual T35): seta para cima
  // ao enviar, quadrado de parar durante um turno — o nome vai em
  // aria-label/title, nunca em texto visível (ver updateSend).
  const sendBtn = h("button", "send", "↑")
  sendBtn.type = "button"
  sendBtn.title = "Enviar"
  sendBtn.setAttribute("aria-label", "Enviar")
  // Botão dividido enquanto o agente está ocupado (T55, estilo Copilot): um
  // botão "▾" compacto ao lado do Enviar/Parar abre o menu com "Pôr na fila"
  // (predefinido, o comportamento actual), "Orientar" (steer) e "Parar e
  // enviar". Escondido quando livre (ver updateSend).
  const sendMenuBtn = h("button", "send-menu-btn hidden", "▾")
  sendMenuBtn.type = "button"
  sendMenuBtn.title = "Opções de envio"
  sendMenuBtn.setAttribute("aria-label", "Opções de envio")
  sendMenuBtn.setAttribute("aria-expanded", "false")
  sendMenuBtn.setAttribute("aria-controls", "composer-send-pop")
  const sendPop = h("div", "composer-effort composer-sendpop hidden")
  sendPop.id = "composer-send-pop"
  sendPop.setAttribute("role", "dialog")
  sendPop.setAttribute("aria-label", "Opções de envio")
  // Barra do compositor (T35), por baixo da caixa de texto, da esquerda para
  // a direita: anexar, comandos, tempo da sessão, subagentes, modelo,
  // esforço (T41, logo a seguir ao modelo), modo e — à direita —
  // enviar/parar. Tudo texto criado com textContent.
  const agentsPop = h("div", "composer-agents hidden")
  agentsPop.id = "composer-agents-pop"
  agentsPop.setAttribute("role", "dialog")
  agentsPop.setAttribute("aria-label", "Subagentes")
  const effortPop = h("div", "composer-effort hidden")
  effortPop.id = "composer-effort-pop"
  effortPop.setAttribute("role", "dialog")
  effortPop.setAttribute("aria-label", "Esforço")
  const modePop = h("div", "composer-effort composer-mode-pop hidden")
  modePop.id = "composer-mode-pop"
  modePop.setAttribute("role", "dialog")
  modePop.setAttribute("aria-label", "Modo de permissão")
  const agentPop = h("div", "composer-effort composer-agentpop hidden")
  agentPop.id = "composer-agent-pop"
  agentPop.setAttribute("role", "dialog")
  agentPop.setAttribute("aria-label", "Agente")
  const composerBar = h("div", "composer-bar")
  composerBar.setAttribute("role", "toolbar")
  composerBar.setAttribute("aria-label", "Barra do compositor")
  const attachBtn = h("button", "composer-btn", "+")
  attachBtn.type = "button"
  attachBtn.title = "Anexar ficheiro (abre o menu do @)"
  attachBtn.setAttribute("aria-label", "Anexar ficheiro")
  attachBtn.addEventListener("click", () => openAttachMenu())
  // Microphone (T71): compact, works at 270 px. The recording state
  // comes only from the extension (`dictationState`); the click just
  // toggles, and never steals the composer's text.
  const micBtn = h("button", "composer-btn composer-mic", "🎤")
  micBtn.type = "button"
  micBtn.title = "Ditar por voz"
  micBtn.setAttribute("aria-label", "Ditar por voz")
  micBtn.setAttribute("aria-pressed", "false")
  micBtn.addEventListener("click", () =>
    post({ type: "toggleDictation", recording: S.dictationRecording === true }),
  )
  const slashBtn = h("button", "composer-btn", "/")
  slashBtn.type = "button"
  slashBtn.title = "Comandos de barra"
  slashBtn.setAttribute("aria-label", "Abrir o menu de comandos")
  slashBtn.addEventListener("click", () => openSlashBar())
  const sessionTimeEl = h("span", "composer-time hidden")
  const agentsDot = h("span", "composer-agents-dot")
  // Número e palavra em spans separados (2ª revisão visual T35): abaixo
  // dos 340px o CSS esconde a palavra e fica só ponto + número.
  const agentsCountEl = h("span", "composer-agents-count", "0")
  const agentsWordEl = h("span", "composer-agents-word", "subagentes")
  const agentsPill = h("button", "composer-pill composer-agents-pill")
  agentsPill.type = "button"
  agentsPill.title = "0 subagentes a correr. Mostrar subagentes"
  agentsPill.setAttribute("aria-label", "Subagentes a correr: 0. Mostrar subagentes")
  agentsPill.setAttribute("aria-expanded", "false")
  agentsPill.setAttribute("aria-controls", "composer-agents-pop")
  agentsPill.append(agentsDot, agentsCountEl, agentsWordEl)
  agentsPill.addEventListener("click", () => {
    S.agentsOpen = !S.agentsOpen
    renderAgentsPop()
  })
  const modelNameEl = h("span", "composer-model-name")
  // T73: modelo real atrás do alias ("→ deepseek-v4.1-flash"); encolhe
  // primeiro (CSS) e esconde-se sem alias — o nome curto fica legível.
  const modelBehindEl = h("span", "composer-model-behind hidden")
  const modelPill = h("button", "composer-pill composer-model-pill")
  modelPill.type = "button"
  modelPill.title = "Escolher o modelo"
  modelPill.setAttribute("aria-label", "Modelo. Escolher modelo")
  modelPill.append(h("span", "composer-pill-prefix", "Modelo:"), modelNameEl, modelBehindEl)
  modelPill.addEventListener("click", () => post({ type: "pickModel" }))
  // Pílula do esforço (T41): mostra a variante guardada do modelo activo
  // (`⚡ high`) ou `Padrão`; esconde-se quando o modelo não tem variantes.
  // Pílula do grafo (T45): logo a seguir à do esforço — "Grafo: há 2 h",
  // "Grafo: desatualizado" ou "Grafo: não gerado"; um clique gera quando
  // falta e actualiza quando está desatualizado (a extensão decide).
  const graphLabelEl = h("span", "composer-graph-label", "Grafo: não gerado")
  const graphPill = h("button", "composer-pill composer-graph-pill")
  graphPill.type = "button"
  graphPill.title = "Grafo do projeto não gerado. Gerar o grafo"
  graphPill.setAttribute("aria-label", "Grafo do projeto não gerado. Gerar o grafo")
  graphPill.append(h("span", "composer-pill-prefix", "Grafo:"), graphLabelEl)
  graphPill.addEventListener("click", () => {
    if (!S.graphBuilding) post({ type: "buildGraph" })
  })
  const graphWrap = h("span", "composer-graph-wrap")
  graphWrap.append(graphPill)
  // Pílula MCP (T53): só aparece quando há servidor falhado ou a precisar
  // de autenticação ("MCP: 1 com erro"); um clique abre o painel `/mcp`
  // na extensão (a lista/estado vivem lá, aqui só esta fotografia).
  const mcpLabelEl = h("span", "composer-mcp-label", "MCP")
  const mcpPill = h("button", "composer-pill composer-mcp-pill")
  mcpPill.type = "button"
  mcpPill.title = "Servidores MCP com problemas. Gerir servidores MCP"
  mcpPill.setAttribute("aria-label", "Servidores MCP com problemas. Gerir servidores MCP")
  mcpPill.append(mcpLabelEl)
  mcpPill.addEventListener("click", () => post({ type: "manageMcp" }))
  const mcpWrap = h("span", "composer-mcp-wrap hidden")
  mcpWrap.append(mcpPill)
  // T63: pílula "N tarefas" — só aparece com tarefas em execução (a lista
  // vem da extensão em `runningTasks`); um clique abre o `/tasks`.
  const tasksLabelEl = h("span", "composer-tasks-label", "1 tarefa")
  const tasksPill = h("button", "composer-pill composer-tasks-pill")
  tasksPill.type = "button"
  tasksPill.title = "Tarefas em execução. Ver tarefas"
  tasksPill.setAttribute("aria-label", "Tarefas em execução. Ver tarefas")
  tasksPill.append(tasksLabelEl)
  tasksPill.addEventListener("click", () => post({ type: "openTasks" }))
  const tasksWrap = h("span", "composer-tasks-wrap hidden")
  tasksWrap.append(tasksPill)
  // Estilo de saída (T70): pílula só com estilo ≠ "Padrão"; o texto vem da
  // extensão (`outputStyleChanged`) e um clique pede o QuickPick
  // (`pickOutputStyle` — o mesmo do `/output-style`). Área compacta
  // partilhada com a linha de estado: uma de cada vez, truncada com
  // reticências e `title` completo, para a barra nunca partir a 270px.
  const styleLabelEl = h("span", "composer-style-label")
  const stylePill = h("button", "composer-pill composer-style-pill")
  stylePill.type = "button"
  stylePill.title = "Estilo de saída"
  stylePill.setAttribute("aria-label", "Estilo de saída")
  stylePill.append(styleLabelEl)
  stylePill.addEventListener("click", () => post({ type: "pickOutputStyle" }))
  const styleWrap = h("span", "composer-style-wrap hidden")
  styleWrap.append(stylePill)
  // Linha de estado personalizada (T70): texto já limpo pela extensão
  // (`statusLine`, máx. 120 caracteres sem ANSI); vazia esconde-se. Não é
  // clicável — é só leitura, na mesma área compacta da pílula do estilo.
  const statusLineEl = h("span", "composer-statusline hidden")
  statusLineEl.setAttribute("aria-label", "Linha de estado")
  const styleStatusWrap = h("span", "composer-style-status-wrap")
  styleStatusWrap.append(styleWrap, statusLineEl)
  const effortLabelEl = h("span", "composer-effort-label")
  const effortPill = h("button", "composer-pill composer-effort-pill")
  effortPill.type = "button"
  effortPill.title = "Esforço. Escolher esforço"
  effortPill.setAttribute("aria-label", "Esforço: Padrão. Escolher esforço")
  effortPill.setAttribute("aria-expanded", "false")
  effortPill.setAttribute("aria-controls", "composer-effort-pop")
  effortPill.append(h("span", "composer-pill-prefix", "Esforço:"), effortLabelEl)
  effortPill.addEventListener("click", () => toggleEffortPop())
  // A pílula e o menu vivem num invólucro posicionado (CSS): o menu é um
  // popover compacto ancorado acima da pílula, não um bloco de largura
  // total no rodapé.
  const effortWrap = h("span", "composer-effort-wrap")
  effortWrap.append(effortPill, effortPop)
  const modeIconEl = h("span", "composer-mode-icon")
  const modeLabelEl = h("span", "composer-mode-label")
  const modePill = h("button", "composer-pill composer-mode-pill")
  modePill.type = "button"
  modePill.title = "Modo de permissão — clica para escolher (Shift+Tab no input alterna)"
  modePill.setAttribute("aria-label", "Modo de permissão: Perguntar. Escolher modo")
  modePill.setAttribute("aria-expanded", "false")
  modePill.setAttribute("aria-controls", "composer-mode-pop")
  modePill.append(h("span", "composer-pill-prefix", "Modo:"), modeIconEl, modeLabelEl)
  modePill.addEventListener("click", () => toggleModePop())
  // Pílula e menu do modo num invólucro posicionado, como o do esforço;
  // o menu abre por cima e encostado à direita (a pílula está no fim).
  const modeWrap = h("span", "composer-mode-wrap")
  modeWrap.append(modePill, modePop)
  // Pílula do agente (T52), logo antes do modo (que empurra para a direita
  // com o margin-left auto): mostra o agente primário activo; o clique
  // abre o menu dos primários (a extensão valida e confirma).
  const agentNameEl = h("span", "composer-agent-name", "build")
  const agentPill = h("button", "composer-pill composer-agent-pill")
  agentPill.type = "button"
  agentPill.title = "Agente: build. Escolher agente"
  agentPill.setAttribute("aria-label", "Agente: build. Escolher agente")
  agentPill.setAttribute("aria-expanded", "false")
  agentPill.setAttribute("aria-controls", "composer-agent-pop")
  agentPill.append(h("span", "composer-pill-prefix", "Agente:"), agentNameEl)
  agentPill.addEventListener("click", () => toggleAgentPop())
  const agentWrap = h("span", "composer-agent-wrap")
  agentWrap.append(agentPill, agentPop)
  // Sem espaçador: o margin-left auto do invólucro do modo (CSS) encosta o
  // modo e o enviar à direita e deixa a pílula do modelo encolher.
  // Modo e Enviar quebram juntos: o Enviar nunca fica sozinho numa linha.
  // O menu do botão dividido (T55) vive no mesmo invólucro posicionado do
  // modo: o popover ancora nele e encosta à direita; o botão "▾" só aparece
  // com o agente ocupado (updateSend) e nunca sai da vista.
  const sendWrap = h("span", "composer-send-wrap")
  sendWrap.append(modeWrap, sendMenuBtn, sendBtn, sendPop)
  composerBar.append(attachBtn, slashBtn, micBtn, sessionTimeEl, agentsPill, modelPill, effortWrap, graphWrap, mcpWrap, tasksWrap, agentWrap, styleStatusWrap, sendWrap)
  footer.append(shellChip, input, agentsPop, composerBar)
  // Barra da quick chat (T60): só quando a extensão manda `quickChat` com
  // `quick: true` — texto via textContent, "Manter" pede `keepQuickChat`.
  const quickBar = h("div", "quick-bar hidden")
  const quickText = h("span", "quick-text", "Chat rápido: a sessão é apagada ao fechar")
  const quickKeepBtn = h("button", "btn secondary quick-keep", "Manter")
  quickKeepBtn.type = "button"
  quickKeepBtn.title = "Manter a sessão depois de fechar (deixa de ser efémera)"
  quickKeepBtn.setAttribute("aria-label", "Manter a sessão do chat rápido")
  quickKeepBtn.addEventListener("click", () => post({ type: "keepQuickChat" }))
  quickBar.append(quickText, quickKeepBtn)
  function renderQuickBar() {
    quickBar.classList.toggle("hidden", S.quickChat !== true)
  }
  app.append(header, quickBar, usageWrap, list, planReviewWrap, redoWrap, findWrap, sideCardWrap, chipsRow, implicitRow, changesWrap, todosWrap, queueWrap, slashMenu, mentionMenu, footer)

  // ---------- estado UI ----------
  function agentCleanName(v) {
    return typeof v === "string" && v.trim() !== "" ? v.trim() : ""
  }
  function setAgent(a) {
    // Sem botões Build/Plan no cabeçalho (revisão visual T35): o agente só
    // se guarda para enviar e repor a vista — e a pílula do agente (T52)
    // mostra-o. Segue o modo em applyMode e as mudanças da extensão
    // (`init`, `agentChanged` dos slash /plan e /build, `agentsChanged` da
    // pílula). Qualquer nome primário vale; vazio conta como `build`.
    S.agent = agentCleanName(a) || "build"
    saveState()
    agentNameEl.textContent = S.agent
    agentPill.title = "Agente: " + S.agent + ". Escolher agente"
    agentPill.setAttribute("aria-label", "Agente: " + S.agent + ". Escolher agente")
  }
  // Lista de primários conhecidos (T52): a que a extensão mandou; sem ela
  // (servidor a arrancar/leitura falhada) a pílula oferece só build/plan.
  function primaryAgentOptions() {
    if (Array.isArray(S.primaryAgents) && S.primaryAgents.length) return S.primaryAgents
    return [
      { name: "build", mode: "primary", description: "" },
      { name: "plan", mode: "primary", description: "" },
    ]
  }
  function applyAgentsList(agents, agent) {
    S.primaryAgents = (Array.isArray(agents) ? agents : []).filter(
      (a) => a && typeof a.name === "string" && agentCleanName(a.name),
    )
    const clean = agentCleanName(agent)
    if (clean) setAgent(clean)
    else if (S.primaryAgents.length && !S.primaryAgents.some((a) => a.name === S.agent)) {
      setAgent(S.primaryAgents[0].name)
    }
    renderComposerBar()
  }
  // Modelos a partir de `init`/`models` (T26): o modelo guardado no estado
  // da vista mantém-se quando existe na lista nova (como hoje), senão vale o
  // predefinido (o primeiro); o efectivo confirma-se à extensão e pinta-se
  // na pílula do compositor (T35), que substituiu o `<select>` do cabeçalho.
  function applyModels(models, defaultModelID) {
    S.models = models || []
    const has = (id) => S.models.some((o) => o.modelID === id)
    S.model = has(S.model) ? S.model : defaultModelID
    saveState()
    post({ type: "selectModel", modelID: S.model })
    renderComposerBar()
  }
  // Aplica um modo (seletor, Shift+Tab, `modeChanged`, `init`): entrar em plan
  // põe o agente plan e sair de plan volta ao agente activo guardado (T52;
  // `build` sem nenhuma escolha) — a mesma regra de `agentAfterModeChange`
  // em src/core/permissions.ts, guardando o nome fora do Plan. Com
  // `announce`, diz o modo à extensão, que é quem auto-responde às
  // permissões `edit`.
  function applyMode(mode, announce) {
    const previous = S.mode
    const next = isPermissionMode(mode) ? mode : "ask"
    if (next === "plan" && previous !== "plan") {
      S.agentBeforePlan = agentCleanName(S.agent) || "build"
    }
    S.mode = next
    if (next === "plan") setAgent("plan")
    else if (previous === "plan") setAgent(S.agentBeforePlan || "build")
    saveState()
    if (announce) post({ type: "setMode", mode: next })
    renderComposerBar()
  }

  // ---------- barra do compositor (T35) ----------
  // Pinta tempo, subagentes, modelo e modo. Só textContent — nada de HTML
  // com texto não escapado. Reende os botões principais a cada mudança de
  // estado relevante (modelos, modo, parts das tools).
  function updateSessionTime() {
    const label = fmtSessionElapsed(S.sessionStartedAt, Date.now())
    sessionTimeEl.textContent = label
    sessionTimeEl.classList.toggle("hidden", !label)
    sessionTimeEl.title = label ? "Tempo desde a primeira mensagem da sessão" : ""
    if (label) sessionTimeEl.setAttribute("aria-label", "Tempo de sessão: " + label)
    else sessionTimeEl.removeAttribute("aria-label")
    updateGraphPill()
  }
  // Pílula do grafo (T45): o rótulo vem da extensão (`graphChanged`); a
  // idade recalcula-se a cada minuto sobre `builtAt`. Durante a geração
  // mostra "A gerar…" sem perder a fotografia anterior.
  function updateGraphPill() {
    if (S.graphBuilding) {
      graphLabelEl.textContent = "A gerar…"
      graphPill.title = "A gerar o grafo do projeto…"
      graphPill.setAttribute("aria-label", "A gerar o grafo do projeto")
      graphPill.disabled = true
      return
    }
    graphPill.disabled = false
    const graph = S.graph
    const label = graphPillLabelJs(graph, Date.now())
    graphLabelEl.textContent = label.replace(/^Grafo:\s*/, "")
    const title =
      graph && typeof graph.title === "string" && graph.title
        ? graph.title
        : label === "Grafo: não gerado"
          ? "Grafo do projeto não gerado. Gerar o grafo"
          : label === "Grafo: desatualizado"
            ? "Grafo do projeto desatualizado. Atualizar o grafo"
            : label + ". Grafo do projeto"
    graphPill.title = title
    graphPill.setAttribute("aria-label", title)
  }
  // Pílula MCP (T53): mostra o resumo só quando há falhados/precisa de
  // autenticação; o texto vem da extensão (`mcpChanged`).
  function updateMcpPill() {
    const summary = S.mcpSummary || mcpSummaryJs(S.mcpServers)
    if (!summary) {
      mcpWrap.classList.add("hidden")
      return
    }
    mcpWrap.classList.remove("hidden")
    mcpLabelEl.textContent = summary.label
    mcpPill.title = summary.label + ". Gerir servidores MCP"
    mcpPill.setAttribute("aria-label", summary.label + ". Gerir servidores MCP")
  }
  // T63: pílula "N tarefas" — a lista vem da extensão (`runningTasks`);
  // escondida com zero. O tempo decorrido actualiza-se no temporizador
  // de um minuto (só repinta textos, como o tempo da sessão).
  function updateTasksPill() {
    const tasks = Array.isArray(S.runningTasks) ? S.runningTasks : []
    const label = tasksPillLabelJs(tasks.length)
    tasksWrap.classList.toggle("hidden", !label)
    if (!label) return
    tasksLabelEl.textContent = label
    tasksPill.title = label + " em execução. Ver tarefas"
    tasksPill.setAttribute("aria-label", label + " em execução. Ver tarefas")
  }
  // Estilo de saída + linha de estado (T70): partilham uma área compacta —
  // a pílula só aparece com estilo ≠ "Padrão" e a linha só com texto; os
  // dois truncam com reticências (CSS) e o `title` traz o texto completo.
  function renderStyleStatus() {
    const isDefault = !S.outputStyleID || S.outputStyleID === "default"
    styleWrap.classList.toggle("hidden", isDefault)
    if (!isDefault) {
      const label = S.outputStyleLabel || S.outputStyleID
      styleLabelEl.textContent = label
      const title = "Estilo de saída: " + label + ". Escolher estilo de saída"
      stylePill.title = title
      stylePill.setAttribute("aria-label", title)
    }
    const line = typeof S.statusLineText === "string" ? S.statusLineText.trim() : ""
    statusLineEl.textContent = line
    statusLineEl.classList.toggle("hidden", !line)
    if (line) {
      statusLineEl.title = line
      statusLineEl.setAttribute("aria-label", "Linha de estado: " + line)
    }
    styleStatusWrap.classList.toggle("hidden", isDefault && !line)
  }
  function renderComposerBar() {
    updateImageWarning()
    updateSessionTime()
    renderStyleStatus()
    const entries = composerSubagentEntries()
    const running = entries.filter((e) => e.running).length
    agentsCountEl.textContent = String(running)
    agentsWordEl.textContent = running === 1 ? "subagente" : "subagentes"
    agentsDot.classList.toggle("on", running > 0)
    // title/aria mantêm o nome completo quando a palavra está escondida
    // pelo CSS (abaixo dos 340px só se vê ponto + número).
    agentsPill.title = composerSubagentsLabel(running) + " a correr. Mostrar subagentes"
    agentsPill.setAttribute("aria-label", "Subagentes a correr: " + running + ". Mostrar subagentes")
    agentsPill.setAttribute("aria-expanded", String(!!S.agentsOpen))
    const option = S.models.find((o) => o && o.modelID === S.model)
    const pill = option ? { name: shortModelName(option.modelID) } : { name: shortModelName(S.model) }
    modelNameEl.textContent = pill.name || S.model || ""
    // T73: modelo real atrás do alias activo (só texto, via textContent);
    // o span "→ real" encolhe primeiro e o title/aria carregam o texto
    // completo. Sem alias, a pílula fica como antes.
    const aliasInfo = S.model && S.modelAliases ? S.modelAliases[S.model] : undefined
    const behind = aliasInfo && typeof aliasInfo.model === "string" && aliasInfo.model ? aliasInfo.model : ""
    if (behind) {
      modelBehindEl.textContent = "→ " + behind
      modelBehindEl.classList.remove("hidden")
    } else {
      modelBehindEl.textContent = ""
      modelBehindEl.classList.add("hidden")
    }
    const fullName = S.model || "não escolhido"
    const detailText = aliasInfo && typeof aliasInfo.detail === "string" ? aliasInfo.detail.trim() : ""
    const pillTitle = behind
      ? "Modelo: " + fullName + " → " + behind + (detailText ? ". " + detailText : "") + ". Escolher modelo"
      : detailText
        ? "Modelo: " + fullName + ". " + detailText + ". Escolher modelo"
        : "Modelo: " + fullName + ". Escolher modelo"
    modelPill.title = pillTitle
    modelPill.setAttribute("aria-label", pillTitle)
    // Pílula do esforço (T41): logo a seguir à do modelo e no único lugar
    // onde o esforço aparece na barra; esconde-se (e fecha o menu) quando o
    // modelo activo não oferece variantes.
    const effortVariants = effortVariantsForJs(S.model)
    const effortVariant = currentEffortVariantJs()
    effortWrap.classList.toggle("hidden", effortVariants.length === 0)
    if (effortVariants.length === 0 && S.effortOpen) {
      S.effortOpen = false
      effortPop.classList.add("hidden")
    }
    effortLabelEl.textContent = effortPillLabelJs(effortVariant)
    effortPill.title = "Esforço: " + (effortVariant || "Padrão") + ". Escolher esforço"
    effortPill.setAttribute("aria-label", "Esforço: " + (effortVariant || "Padrão") + ". Escolher esforço")
    effortPill.setAttribute("aria-expanded", String(!!S.effortOpen))
    // Pílula do agente (T52): o nome activo (o do modo plan incluido);
    // o menu repinta-se quando aberto.
    agentNameEl.textContent = S.agent || "build"
    agentPill.title = "Agente: " + (S.agent || "build") + ". Escolher agente"
    agentPill.setAttribute("aria-label", "Agente: " + (S.agent || "build") + ". Escolher agente")
    agentPill.setAttribute("aria-expanded", String(!!S.agentPickerOpen))
    if (S.agentPickerOpen) renderAgentPop()
    const modeLabel = permissionModeLabel(S.mode)
    modeIconEl.textContent = PERMISSION_MODE_ICONS[isPermissionMode(S.mode) ? S.mode : "ask"]
    modeLabelEl.textContent = modeLabel
    // title/aria mantêm o nome do modo quando o texto está escondido
    // pelo CSS (abaixo dos 340px só se vê o ícone).
    modePill.title = "Modo de permissão: " + modeLabel + " — clica para escolher (Shift+Tab no input alterna)"
    modePill.setAttribute("aria-label", "Modo de permissão: " + modeLabel + ". Escolher modo")
    modePill.setAttribute("aria-expanded", String(!!S.modeOpen))
    if (S.agentsOpen) renderAgentsPop()
    if (S.effortOpen) renderEffortPop()
    if (S.modeOpen) renderModePop()
  }
  // Lista de subagentes da pílula (T35): título e estado de cada tool task;
  // o clique fecha a lista e foca o bloco correspondente nas mensagens.
  // Com o foco do teclado dentro da lista não se reconstrói — reconstruir
  // deitava fora o elemento focado a cada parte actualizada.
  function renderAgentsPop() {
    agentsPill.setAttribute("aria-expanded", String(!!S.agentsOpen))
    if (!S.agentsOpen) {
      agentsPop.classList.add("hidden")
      return
    }
    if (agentsPop.contains(document.activeElement)) return
    agentsPop.textContent = ""
    const entries = composerSubagentEntries()
    if (!entries.length) {
      agentsPop.append(h("div", "composer-agents-empty", "Sem subagentes nesta sessão."))
    } else {
      for (const entry of entries) {
        const row = h("div", "composer-agents-row")
        const item = h("button", "composer-agents-item")
        item.type = "button"
        item.setAttribute("aria-label", "Ir para o subagente: " + entry.title + ", " + subagentStatusPt(entry.status))
        item.append(
          h("span", "composer-agents-title", entry.title),
          h("span", "composer-agents-status", subagentStatusPt(entry.status)),
        )
        item.addEventListener("click", () => focusSubagentBlock(entry.partID))
        row.append(item)
        // "Ver no trace" (T44): acção secundária por subagente conhecido,
        // abre a página do agent-traces com a sessão filha. Sem sessão
        // ligada, a acção não aparece (não há para onde ir).
        if (entry.sessionID) {
          const traceBtn = h("button", "composer-agents-trace", "Ver no trace")
          traceBtn.type = "button"
          traceBtn.title = "Ver no trace"
          traceBtn.setAttribute("aria-label", "Ver no trace: " + entry.title)
          traceBtn.addEventListener("click", (ev) => {
            if (ev && ev.stopPropagation) ev.stopPropagation()
            post({ type: "showSubagentTrace", sessionID: entry.sessionID })
          })
          row.append(traceBtn)
        }
        agentsPop.append(row)
      }
    }
    agentsPop.classList.remove("hidden")
  }
  function focusSubagentBlock(partID) {
    S.agentsOpen = false
    renderAgentsPop()
    const entry = S.parts.get(partID)
    if (!entry) return
    const el = entry.el
    // A tool `task` é agora uma linha única (T36): focar o bloco é expandir
    // a linha e pôr o foco no botão da linha.
    S.toolExpanded.add(partID)
    renderPart(entry)
    relayoutReadingGroups(entry.part.messageID)
    if (el.scrollIntoView) {
      try {
        el.scrollIntoView({ block: "center" })
      } catch (e) {
        el.scrollIntoView()
      }
    }
    el.classList.add("composer-focus-flash")
    setTimeout(() => el.classList.remove("composer-focus-flash"), 1500)
    const lineBtn = el.querySelector ? el.querySelector(".tool-line") : null
    if (lineBtn && lineBtn.focus) {
      try {
        lineBtn.focus()
      } catch (e) {
        // A linha já ficou visível e destacada; sem foco é aceitável.
      }
    }
  }
  agentsPop.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return
    e.preventDefault()
    S.agentsOpen = false
    renderAgentsPop()
    agentsPill.focus()
  })
  // Menu da pílula do esforço (T41): popover compacto ancorado acima da
  // pílula (invólucro em CSS), com `Padrão` primeiro e as variantes do
  // modelo activo pela escala conhecida; a actual leva a marca. Escolher
  // avisa a extensão — que valida, guarda por modelo e confirma com
  // `effortChanged` — e fecha o menu de volta ao foco na pílula. Com o
  // foco do teclado dentro da lista não se reconstrói, como na dos
  // subagentes. Esc e clique fora fecham; setas movem, Enter escolhe.
  function closeEffortPop(refocusPill) {
    if (!S.effortOpen) return
    S.effortOpen = false
    renderEffortPop()
    if (refocusPill && effortPill.focus) {
      try {
        effortPill.focus()
      } catch (e) {
        // Sem foco é aceitável; o menu fechou na mesma.
      }
    }
  }
  function toggleEffortPop() {
    S.effortOpen = !S.effortOpen
    renderEffortPop()
    if (S.effortOpen) {
      const first =
        effortPop.querySelector(".composer-effort-item.selected") ||
        effortPop.querySelector(".composer-effort-item")
      if (first && first.focus) {
        try {
          first.focus()
        } catch (e) {
          // Sem foco é aceitável; o menu continua aberto e clicável.
        }
      }
    }
  }
  function renderEffortPop() {
    effortPill.setAttribute("aria-expanded", String(!!S.effortOpen))
    if (!S.effortOpen) {
      effortPop.classList.add("hidden")
      return
    }
    if (effortPop.contains(document.activeElement)) return
    effortPop.textContent = ""
    const current = currentEffortVariantJs()
    for (const variant of [undefined, ...effortVariantsForJs(S.model)]) {
      const isCurrent = variant === current || (variant === undefined && current === undefined)
      const item = h("button", "composer-effort-item" + (isCurrent ? " selected" : ""))
      item.type = "button"
      item.setAttribute("aria-label", (variant || "Padrão") + (isCurrent ? ", actual" : ""))
      item.append(h("span", "composer-effort-item-label", variant || "Padrão"))
      if (isCurrent) item.append(h("span", "composer-effort-item-check", "✓"))
      item.addEventListener("click", () => chooseEffort(variant))
      effortPop.append(item)
    }
    effortPop.classList.remove("hidden")
  }
  function chooseEffort(variant) {
    const modelID = S.model
    if (typeof modelID === "string" && modelID) {
      // Optimista (T41): a extensão confirma com `effortChanged` a seguir;
      // inválida, ela responde com um erro e o valor confirmado repõe-se.
      if (variant) S.effortByModel[modelID] = variant
      else delete S.effortByModel[modelID]
      const msg = { type: "setEffort", modelID }
      if (variant) msg.variant = variant
      post(msg)
    }
    S.effortOpen = false
    renderEffortPop()
    renderComposerBar()
    effortPill.focus()
  }
  function focusEffortItem(which) {
    const items = [...effortPop.querySelectorAll(".composer-effort-item")]
    if (!items.length) return
    const index = items.indexOf(document.activeElement)
    const selected = items.find((item) => item.classList.contains("selected")) || items[0]
    const next =
      index < 0
        ? which === "prev"
          ? selected
          : items[0]
        : which === "next"
          ? items[(index + 1 + items.length) % items.length]
          : which === "prev"
            ? items[(index - 1 + items.length) % items.length]
            : selected
    if (next && next.focus) next.focus()
  }
  effortPop.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault()
      closeEffortPop(true)
      return
    }
    if (e.key === "Enter") {
      // Enter escolhe o item focado (o clique nativo do botão ficaria
      // suprimido pelo preventDefault, por isso dispara-se uma só vez).
      const active = document.activeElement
      if (active && active !== effortPop && effortPop.contains(active) && active.click) {
        e.preventDefault()
        active.click()
      }
      return
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    focusEffortItem(e.key === "ArrowDown" ? "next" : "prev")
  })
  // Com o foco ainda na pílula (menu aberto sem foco no item, ou reaberto
  // por teclado): Esc fecha, setas entram no menu; Enter/Espaço nativos da
  // pílula continuam a abrir/fechar pelo clique.
  effortPill.addEventListener("keydown", (e) => {
    if (!S.effortOpen) return
    if (e.key === "Escape") {
      e.preventDefault()
      closeEffortPop(false)
      return
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    focusEffortItem(e.key === "ArrowDown" ? "next" : "prev")
  })
  // Clique fora do invólucro (pílula + menu) fecha o menu do esforço, sem
  // roubar o foco a quem recebeu o clique.
  document.addEventListener("click", (e) => {
    if (!S.effortOpen) return
    const target = e.target
    if (target && effortWrap.contains(target)) return
    closeEffortPop(false)
  })

  // ---------- menu do modo de permissão ----------
  // Mesmo comportamento do menu do esforço: um item por modo, o actual com
  // a marca; escolher aplica o modo (e avisa a extensão) e devolve o foco à
  // pílula. Esc e clique fora fecham; setas movem, Enter escolhe.
  function focusFirst(el) {
    if (el && el.focus) {
      try {
        el.focus()
      } catch (e) {
        // Sem foco é aceitável; o menu continua aberto e clicável.
      }
    }
  }
  function closeModePop(refocusPill) {
    if (!S.modeOpen) return
    S.modeOpen = false
    renderModePop()
    if (refocusPill) focusFirst(modePill)
  }
  function toggleModePop() {
    S.modeOpen = !S.modeOpen
    renderModePop()
    if (S.modeOpen) {
      focusFirst(modePop.querySelector(".composer-effort-item.selected") || modePop.querySelector(".composer-effort-item"))
    }
  }
  function renderModePop() {
    modePill.setAttribute("aria-expanded", String(!!S.modeOpen))
    if (!S.modeOpen) {
      modePop.classList.add("hidden")
      return
    }
    if (modePop.contains(document.activeElement)) return
    modePop.textContent = ""
    const current = isPermissionMode(S.mode) ? S.mode : "ask"
    for (const mode of PERMISSION_MODES) {
      const isCurrent = mode.id === current
      const item = h("button", "composer-effort-item" + (isCurrent ? " selected" : ""))
      item.type = "button"
      item.setAttribute("aria-label", mode.label + (isCurrent ? ", actual" : ""))
      item.append(
        h("span", "composer-mode-icon", PERMISSION_MODE_ICONS[mode.id]),
        h("span", "composer-effort-item-label", mode.label),
      )
      if (isCurrent) item.append(h("span", "composer-effort-item-check", "✓"))
      item.addEventListener("click", () => {
        S.modeOpen = false
        renderModePop()
        if (mode.id !== S.mode) applyMode(mode.id, true)
        focusFirst(modePill)
      })
      modePop.append(item)
    }
    modePop.classList.remove("hidden")
  }
  function focusModeItem(which) {
    const items = [...modePop.querySelectorAll(".composer-effort-item")]
    if (!items.length) return
    const index = items.indexOf(document.activeElement)
    const selected = items.find((item) => item.classList.contains("selected")) || items[0]
    const next =
      index < 0
        ? selected
        : which === "next"
          ? items[(index + 1) % items.length]
          : items[(index - 1 + items.length) % items.length]
    focusFirst(next)
  }
  modePop.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault()
      closeModePop(true)
      return
    }
    if (e.key === "Enter") {
      const active = document.activeElement
      if (active && active !== modePop && modePop.contains(active) && active.click) {
        e.preventDefault()
        active.click()
      }
      return
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    focusModeItem(e.key === "ArrowDown" ? "next" : "prev")
  })
  modePill.addEventListener("keydown", (e) => {
    if (!S.modeOpen) return
    if (e.key === "Escape") {
      e.preventDefault()
      closeModePop(false)
      return
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    focusModeItem(e.key === "ArrowDown" ? "next" : "prev")
  })
  document.addEventListener("click", (e) => {
    if (!S.modeOpen) return
    const target = e.target
    if (target && modeWrap.contains(target)) return
    closeModePop(false)
  })

  // ---------- menu do agente (T52) ----------
  // Mesmo comportamento dos outros menus da barra: um item por agente
  // primário (nome + descrição), o actual com a marca; escolher avisa a
  // extensão (`setAgent`, que valida, guarda por conversa e sai do Plan) e
  // devolve o foco à pílula. Esc e clique fora fecham; setas movem, Enter
  // escolhe. Sem lista conhecida a extensão responde com a actual.
  function closeAgentPop(refocusPill) {
    if (!S.agentPickerOpen) return
    S.agentPickerOpen = false
    renderAgentPop()
    if (refocusPill) focusFirst(agentPill)
  }
  function toggleAgentPop() {
    S.agentPickerOpen = !S.agentPickerOpen
    renderAgentPop()
    if (S.agentPickerOpen && !S.primaryAgents.length) {
      post({ type: "setAgent" })
    }
    if (S.agentPickerOpen) {
      focusFirst(agentPop.querySelector(".composer-effort-item.selected") || agentPop.querySelector(".composer-effort-item"))
    }
  }
  function renderAgentPop() {
    agentPill.setAttribute("aria-expanded", String(!!S.agentPickerOpen))
    if (!S.agentPickerOpen) {
      agentPop.classList.add("hidden")
      return
    }
    if (agentPop.contains(document.activeElement)) return
    agentPop.textContent = ""
    const options = primaryAgentOptions()
    const current = S.agent || "build"
    for (const opt of options) {
      const name = typeof opt.name === "string" ? opt.name : ""
      if (!name) continue
      const isCurrent = name === current
      const desc = typeof opt.description === "string" ? opt.description : ""
      const item = h("button", "composer-effort-item" + (isCurrent ? " selected" : ""))
      item.type = "button"
      item.setAttribute("aria-label", name + (desc ? ". " + desc : "") + (isCurrent ? ", actual" : ""))
      item.append(h("span", "composer-effort-item-label", name))
      if (desc) item.append(h("span", "composer-agent-desc", desc))
      if (isCurrent) item.append(h("span", "composer-effort-item-check", "✓"))
      item.addEventListener("click", () => chooseAgent(name))
      agentPop.append(item)
    }
    if (options.length === 0) {
      agentPop.append(h("div", "composer-agents-empty", "Sem agentes primários conhecidos."))
    }
    agentPop.classList.remove("hidden")
  }
  function chooseAgent(name) {
    const clean = agentCleanName(name)
    S.agentPickerOpen = false
    renderAgentPop()
    if (!clean) return
    // Optimista: a extensão confirma com `agentsChanged`/`agentChanged`
    // (e sai do Plan quando o escolhido não é o plan).
    setAgent(clean)
    post({ type: "setAgent", agent: clean })
    renderComposerBar()
    focusFirst(agentPill)
  }
  function focusAgentItem(which) {
    const items = [...agentPop.querySelectorAll(".composer-effort-item")]
    if (!items.length) return
    const index = items.indexOf(document.activeElement)
    const selected = items.find((item) => item.classList.contains("selected")) || items[0]
    const next =
      index < 0
        ? selected
        : which === "next"
          ? items[(index + 1) % items.length]
          : items[(index - 1 + items.length) % items.length]
    focusFirst(next)
  }
  agentPop.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault()
      closeAgentPop(true)
      return
    }
    if (e.key === "Enter") {
      const active = document.activeElement
      if (active && active !== agentPop && agentPop.contains(active) && active.click) {
        e.preventDefault()
        active.click()
      }
      return
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    focusAgentItem(e.key === "ArrowDown" ? "next" : "prev")
  })
  agentPill.addEventListener("keydown", (e) => {
    if (!S.agentPickerOpen) return
    if (e.key === "Escape") {
      e.preventDefault()
      closeAgentPop(false)
      return
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    focusAgentItem(e.key === "ArrowDown" ? "next" : "prev")
  })
  document.addEventListener("click", (e) => {
    if (!S.agentPickerOpen) return
    const target = e.target
    if (target && agentWrap.contains(target)) return
    closeAgentPop(false)
  })

  // Botão `+` (T35): insere `@` junto ao cursor e abre o mesmo menu de
  // menções de escrever `@` — a query vazia lista ficheiros do workspace.
  function openAttachMenu() {
    const start = input.selectionStart != null ? input.selectionStart : input.value.length
    const end = input.selectionEnd != null ? input.selectionEnd : start
    input.value = input.value.slice(0, start) + "@" + input.value.slice(end)
    // Clique explícito: reabre o menu mesmo que um Esc o tenha dispensado
    // para um `@` na mesma posição (mentionDismissedFor é por posição).
    S.mentionDismissedFor = null
    S.mentionIndex = 0
    input.focus()
    try {
      input.setSelectionRange(start + 1, start + 1)
    } catch (e) {
      // Sem seleção disponível: o cursor fica onde o textarea o puser.
    }
    autosize()
    updateSend()
    renderSlashMenu()
    updateMentionMenu()
  }
  // Botão `/` (T35): abre o menu de slash commands sem deitar fora o
  // rascunho — ele guarda-se e volta ao fechar o menu com Esc (o envio de
  // um comando limpa-o, como o texto do comando).
  function openSlashBar() {
    if (slashFiltered()) {
      input.focus()
      renderSlashMenu()
      return
    }
    S.slashButtonDraft = input.value
    S.slashIndex = 0
    S.slashDismissedFor = null
    input.value = "/"
    input.focus()
    try {
      input.setSelectionRange(1, 1)
    } catch (e) {
      // Sem seleção disponível: o cursor fica onde o textarea o puser.
    }
    autosize()
    updateSend()
    updateMentionMenu()
    renderSlashMenu()
  }

  // ---------- modo shell (T48) ----------
  // Pinta o chip e o input mono; placeholders/aria em pt-PT. Ao entrar,
  // esconde os menus de slash/@ (desativados no modo) e ao sair limpa.
  function applyShellMode(on) {
    S.shellMode = !!on
    shellChip.classList.toggle("hidden", !S.shellMode)
    input.classList.toggle("shell", S.shellMode)
    if (S.shellMode) {
      input.placeholder = "Comando de shell… (Enter corre, Esc sai)"
      input.title = "Modo shell: o comando corre no servidor, sem pedir permissão"
      input.setAttribute("aria-label", "Comando de shell")
    } else {
      input.placeholder = "Escreve uma mensagem… (Enter envia ou põe em fila, Shift+Tab muda o modo)"
      input.title = "Enter envia ou põe em fila; Esc pára o agente; ↑ recupera a última mensagem"
      input.setAttribute("aria-label", "Mensagem")
    }
    if (S.shellMode) {
      slashMenu.classList.add("hidden")
      slashMenu.textContent = ""
      hideMentionMenu()
    }
    updateSend()
  }
  function exitShellMode() {
    if (!S.shellMode) return
    input.value = ""
    applyShellMode(false)
    resetMention()
    autosize()
    renderSlashMenu()
    updateMentionMenu()
    input.focus()
  }
  function updateSend() {
    if (S.busy) {
      // Botão dividido (T55): com texto no input o botão principal continua
      // a ser "Parar" (o comportamento actual), mas o "▾" ao lado abre as
      // opções de envio; sem texto, o "▾" não abre nada útil e some.
      sendBtn.textContent = "■"
      sendBtn.title = S.busy && input.value.trim() ? "Parar" : "Parar"
      sendBtn.setAttribute("aria-label", "Parar")
      sendBtn.classList.add("stop")
      sendBtn.disabled = false
      sendMenuBtn.classList.toggle("hidden", !(input.value.trim() || S.images))
      if (!S.busy) closeSendPop(false)
    } else {
      sendBtn.textContent = "↑"
      sendBtn.title = "Enviar"
      sendBtn.setAttribute("aria-label", "Enviar")
      sendBtn.classList.remove("stop")
      sendBtn.disabled = !input.value.trim() && !S.images
      sendMenuBtn.classList.add("hidden")
      closeSendPop(false)
    }
  }
  // ---------- menu do botão dividido de envio (T55) ----------
  // Mesmo aspecto/comportamento dos menus do esforço/modo: itens com texto
  // em pt-PT e o atalho na mesma linha; Esc/clique fora fecham; setas movem.
  const SEND_OPTIONS = [
    { id: "queue", label: "Pôr na fila", hint: "Enter" },
    { id: "steer", label: "Orientar", hint: "Ctrl+Enter" },
    { id: "stopAndSend", label: "Parar e enviar", hint: "Ctrl+Shift+Enter" },
  ]
  function focusFirstEl(el) {
    if (el && el.focus) {
      try {
        el.focus()
      } catch (e) {
        // Sem foco é aceitável; o menu continua aberto e clicável.
      }
    }
  }
  function renderSendPop() {
    sendMenuBtn.setAttribute("aria-expanded", String(!!S.sendMenuOpen))
    if (!S.sendMenuOpen) {
      sendPop.classList.add("hidden")
      return
    }
    if (sendPop.contains(document.activeElement)) return
    sendPop.textContent = ""
    for (const opt of SEND_OPTIONS) {
      const item = h("button", "composer-effort-item")
      item.type = "button"
      item.setAttribute("aria-label", opt.label + " (" + opt.hint + ")")
      item.append(
        h("span", "composer-effort-item-label", opt.label),
        h("span", "composer-agent-desc", opt.hint),
      )
      item.addEventListener("click", () => {
        closeSendPop(false)
        chooseSendDelivery(opt.id)
      })
      sendPop.append(item)
    }
    sendPop.classList.remove("hidden")
  }
  function toggleSendPop() {
    S.sendMenuOpen = !S.sendMenuOpen
    renderSendPop()
    if (S.sendMenuOpen) {
      focusFirstEl(sendPop.querySelector(".composer-effort-item"))
    }
  }
  function closeSendPop(refocus) {
    if (!S.sendMenuOpen) return
    S.sendMenuOpen = false
    renderSendPop()
    if (refocus) focusFirstEl(sendMenuBtn)
  }
  function focusSendItem(which) {
    const items = [...sendPop.querySelectorAll(".composer-effort-item")]
    if (!items.length) return
    const index = items.indexOf(document.activeElement)
    const next =
      index < 0
        ? items[0]
        : which === "next"
          ? items[(index + 1) % items.length]
          : items[(index - 1 + items.length) % items.length]
    focusFirstEl(next)
  }
  function chooseSendDelivery(delivery) {
    // "Parar e enviar" sem texto não tem nada a enviar: fecha e nada faz.
    if (delivery === "stopAndSend" && !input.value.trim() && !S.images) return
    if (delivery === "steer" && !input.value.trim() && !S.images) return
    send(delivery)
  }
  sendMenuBtn.addEventListener("click", () => toggleSendPop())
  sendPop.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault()
      closeSendPop(true)
      return
    }
    if (e.key === "Enter") {
      const active = document.activeElement
      if (active && active !== sendPop && sendPop.contains(active) && active.click) {
        e.preventDefault()
        active.click()
      }
      return
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    focusSendItem(e.key === "ArrowDown" ? "next" : "prev")
  })
  sendMenuBtn.addEventListener("keydown", (e) => {
    if (!S.sendMenuOpen) return
    if (e.key === "Escape") {
      e.preventDefault()
      closeSendPop(false)
      return
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return
    e.preventDefault()
    focusSendItem(e.key === "ArrowDown" ? "next" : "prev")
  })
  document.addEventListener("click", (e) => {
    if (!S.sendMenuOpen) return
    const target = e.target
    if (target && sendWrap.contains(target)) return
    closeSendPop(false)
  })
  function sendSlash(name, args) {
    // Leitura (T71): /undo e /redo podem remover o turno a ler.
    if (name === "undo" || name === "redo" || name === "new") stopSpeaking()
    post({ type: "slash", name, args: args || "", modelID: S.model, agent: S.agent || "build" })
    // O comando enviado apaga também o rascunho guardado pelo botão `/` (T35).
    S.slashButtonDraft = null
    input.value = ""
    S.slashIndex = 0
    S.slashDismissedFor = null
    resetMention()
    autosize()
    updateSend()
    renderSlashMenu()
  }
  function send(delivery) {
    // Modo shell (T48) ou texto normal começado por `!`: comando para o
    // servidor (`shell`), nunca um prompt. No modo dedicado o rascunho
    // fica no input ao enviar — como no Claude Code, sai-se do modo com
    // Esc ou com um envio; vazio/longo demais fica em `error-notice`.
    // A entrega (T55) só vale para prompts normais: em modo shell ignora-se
    // (o comando entra sempre pela fila quando ocupado, como hoje).
    if (S.shellMode || isShellTextJs(input.value)) {
      const parsed = parseShellInputJs(input.value)
      if (parsed.kind === "empty") {
        if (S.shellMode) exitShellMode()
        return
      }
      if (parsed.kind === "too-long") {
        notice("error-notice", "Comando de shell demasiado longo.")
        return
      }
      const command = parsed.command
      post({ type: "shell", command, modelID: S.model, agent: S.agent || "build" })
      S.lastUserText = "! " + command
      exitShellMode()
      return
    }
    // Imagem colada ainda a ser lida (T51): envia quando ela chegar à extensão.
    if (S.imagesReading) {
      S.sendAfterImages = true
      S.sendAfterImagesDelivery = delivery
      return
    }
    const text = input.value.trim()
    if (!text && !S.images) return
    // Texto começado por "/" fora do menu vai como slash (a extensão decide;
    // comandos que precisam de agente idle são recusados lá). "/" sozinho
    // não envia nada.
    if (text.startsWith("/")) {
      if (text === "/") return
      const m = /^\/([^\s]*)(?:\s+([\s\S]*))?$/.exec(text)
      if (m) {
        sendSlash(m[1], (m[2] || "").trim())
        return
      }
    }
    // Com o agente ocupado a mensagem entra em fila na extensão (T18): aqui
    // envia-se na mesma e é a extensão quem decide, com o `busy` dela. Guardar
    // já a última mensagem para o ↑ a recuperar mesmo antes de ela ter bolha.
    if (text) S.lastUserText = text
    // O agente está parado numa pergunta: o texto escrito responde-lhe.
    if (text && answerOpenQuestionWith(text)) {
      input.value = ""
      resetMention()
      autosize()
      updateSend()
      return
    }
    const sendMsg = { type: "send", text, modelID: S.model, agent: S.agent || "build" }
    if (delivery === "steer" || delivery === "stopAndSend") sendMsg.delivery = delivery
    post(sendMsg)
    S.slashButtonDraft = null
    input.value = ""
    resetMention()
    autosize()
    updateSend()
  }

  // ---------- menu de slash commands ----------
  function slashFiltered() {
    const q = slashMenuQuery(input.value)
    if (q === undefined || S.slashDismissedFor === input.value) return null
    return filterSlashCommands(S.slashCommands, q)
  }
  function renderSlashMenu() {
    const items = slashFiltered()
    // O menu de slash e o de @ nunca estão abertos ao mesmo tempo.
    if (!items || mentionActive()) {
      slashMenu.classList.add("hidden")
      slashMenu.textContent = ""
      return
    }
    if (S.slashIndex >= items.length) S.slashIndex = Math.max(0, items.length - 1)
    if (S.slashIndex < 0) S.slashIndex = 0
    slashMenu.textContent = ""
    if (!items.length) {
      slashMenu.append(h("div", "slash-empty", "Sem comandos correspondentes"))
      slashMenu.classList.remove("hidden")
      return
    }
    items.forEach((c, i) => {
      const item = h("button", "slash-item" + (i === S.slashIndex ? " active" : ""))
      item.type = "button"
      item.setAttribute("role", "option")
      item.setAttribute("aria-selected", String(i === S.slashIndex))
      item.dataset.slashName = c.name
      item.append(h("span", "slash-name", "/" + c.name), h("span", "slash-desc", c.description || ""))
      slashMenu.append(item)
    })
    slashMenu.classList.remove("hidden")
  }
  function chooseSlash() {
    const items = slashFiltered()
    if (!items || !items.length) return false
    const c = items[Math.min(S.slashIndex, items.length - 1)]
    sendSlash(c.name, "")
    return true
  }
  // mousedown (não click) com preventDefault: escolhe sem perder o foco do input.
  slashMenu.addEventListener("mousedown", (e) => {
    const item = e.target.closest ? e.target.closest(".slash-item") : null
    if (!item) return
    e.preventDefault()
    sendSlash(item.dataset.slashName || "", "")
  })

  // ---------- menu de menções @ ----------
  // Fragmento @… junto ao cursor; o menu só pede resultados à extensão
  // (mentionQuery) depois do debounce e só mostra os da query atual.
  function currentMention() {
    const caret = input.selectionStart != null ? input.selectionStart : input.value.length
    return mentionAtCursor(input.value, caret)
  }
  // Dispensado com Esc: não reabre enquanto o mesmo @ (mesmo start) for o
  // fragmento junto ao cursor, mesmo que a query continue a crescer.
  function mentionDismissed(fragment) {
    return !!fragment && S.mentionDismissedFor === fragment.start
  }
  function mentionActive() {
    const fragment = currentMention()
    return !!fragment && !mentionDismissed(fragment) && slashFiltered() === null
  }
  function hideMentionMenu() {
    mentionMenu.classList.add("hidden")
    mentionMenu.textContent = ""
  }
  function clearMentionTimer() {
    if (S.mentionTimer) {
      clearTimeout(S.mentionTimer)
      S.mentionTimer = 0
    }
  }
  // Esquece tudo (enviar, escolher, mudar de sessão): uma resposta tardia já
  // não encontra query pendente e é ignorada.
  function resetMention() {
    clearMentionTimer()
    S.mentionPendingQuery = null
    S.mentionResults = []
    S.mentionItems = []
    S.mentionResultsQuery = null
    S.mentionIndex = 0
    S.mentionDismissedFor = null
    hideMentionMenu()
  }
  // Fecha sem esquecer os resultados: ao voltar o foco, a cache volta a
  // mostrar se a query no cursor ainda for a mesma.
  function closeMentionMenu() {
    clearMentionTimer()
    S.mentionPendingQuery = null
    hideMentionMenu()
  }
  function updateMentionMenu() {
    const fragment = currentMention()
    if (!fragment || mentionDismissed(fragment) || slashFiltered() !== null) {
      if (!fragment) {
        // O @ desapareceu (apagado ou cursor fora dele): o próximo @ é novo.
        S.mentionDismissedFor = null
        S.mentionResults = []
        S.mentionItems = []
        S.mentionResultsQuery = null
        S.mentionIndex = 0
      }
      clearMentionTimer()
      S.mentionPendingQuery = null
      hideMentionMenu()
      return
    }
    if (S.mentionResultsQuery === fragment.query) {
      renderMentionMenu()
      return
    }
    if (S.mentionPendingQuery === fragment.query) return // a aguardar o debounce ou a resposta
    clearMentionTimer()
    S.mentionPendingQuery = fragment.query
    S.mentionTimer = setTimeout(() => {
      S.mentionTimer = 0
      const now = currentMention()
      if (!now || now.query !== S.mentionPendingQuery || mentionDismissed(now) || slashFiltered() !== null) return
      post({ type: "mentionQuery", query: S.mentionPendingQuery })
    }, MENTION_DEBOUNCE_MS)
    hideMentionMenu()
  }
  // T58: itens ricos do menu (ficheiros, pastas, símbolos, imediatos) ou,
  // sem `items` (extensão antiga), os caminhos de `files` como ficheiros.
  function mentionRichItems() {
    if (Array.isArray(S.mentionItems) && S.mentionItems.length) return S.mentionItems.slice(0, MENTION_MAX_RESULTS)
    return (S.mentionResults || []).map((p) => ({ kind: "file", label: p, value: p }))
  }
  function mentionItems() {
    return mentionRichItems()
  }
  function renderMentionMenu() {
    const fragment = currentMention()
    // Só resultados da query atual, nunca com o menu de slash aberto.
    if (!fragment || mentionDismissed(fragment) || slashFiltered() !== null || S.mentionResultsQuery !== fragment.query) {
      hideMentionMenu()
      return
    }
    const items = mentionItems()
    if (S.mentionIndex >= items.length) S.mentionIndex = Math.max(0, items.length - 1)
    if (S.mentionIndex < 0) S.mentionIndex = 0
    mentionMenu.textContent = ""
    if (!items.length) {
      mentionMenu.append(h("div", "mention-empty", "Sem correspondências"))
      mentionMenu.classList.remove("hidden")
      return
    }
    items.forEach((entry, i) => {
      const item = h("button", "mention-item" + (i === S.mentionIndex ? " active" : ""))
      item.type = "button"
      item.setAttribute("role", "option")
      item.setAttribute("aria-selected", String(i === S.mentionIndex))
      item.dataset.mentionIndex = String(i)
      item.dataset.filePath = typeof entry.value === "string" ? entry.value : ""
      const icon = h("span", "mention-icon", mentionKindIconJs(entry.kind || "file"))
      icon.setAttribute("aria-hidden", "true")
      item.append(icon)
      const main = h("span", "mention-main")
      main.append(h("span", "mention-path", entry.label || entry.value || ""))
      if (entry.detail) main.append(h("span", "mention-detail", entry.detail))
      item.append(main)
      mentionMenu.append(item)
    })
    mentionMenu.classList.remove("hidden")
  }
  function chooseMention(indexOrPath) {
    const fragment = currentMention()
    if (!fragment) return false
    // @url:<https URL> e @browser:<https URL> fechados com Espaço/Enter
    // anexam sem consulta (a extensão valida e, no browser, lê o MCP).
    const parsed = parseMentionQueryJs(fragment.query)
    if (parsed.kind === "url") {
      post({ type: "addUrlChip", url: parsed.url })
      input.value = removeMentionFragment(input.value, fragment)
      resetMention()
      input.focus()
      try {
        input.setSelectionRange(fragment.start, fragment.start)
      } catch (e) {}
      autosize()
      updateSend()
      renderSlashMenu()
      return true
    }
    if (parsed.kind === "browserUrl") {
      post({ type: "addBrowserUrlChip", url: parsed.url })
      input.value = removeMentionFragment(input.value, fragment)
      resetMention()
      input.focus()
      try {
        input.setSelectionRange(fragment.start, fragment.start)
      } catch (e) {}
      autosize()
      updateSend()
      renderSlashMenu()
      return true
    }
    const items = mentionItems()
    let entry
    if (typeof indexOrPath === "number") entry = items[indexOrPath]
    else if (typeof indexOrPath === "string" && indexOrPath !== "") {
      entry = items.find((it) => it.value === indexOrPath) || items[Math.min(S.mentionIndex, items.length - 1)]
    } else entry = items[Math.min(S.mentionIndex, items.length - 1)]
    if (!entry) return false
    // T68: item browser — com `value` (URL de `@browser:<URL>`) anexa já;
    // sem `value` (o `@browser` imediato) a extensão pede o URL. O `kind`
    // tipado substitui a comparação com o texto `detail` em pt-PT (item 7).
    if (entry.kind === "browser" && entry.value) {
      post({ type: "addBrowserUrlChip", url: entry.value })
    } else if (entry.kind === "browser") {
      post({ type: "addBrowserChip" })
    } else if (entry.kind === "file" && typeof entry.value === "string" && /^https?:\/\//i.test(entry.value)) {
      post({ type: "addUrlChip", url: entry.value })
    } else if (entry.kind === "file") {
      post({ type: "addFileChip", path: entry.value || entry.label || "" })
    } else {
      post({
        type: "addMentionChip",
        item: {
          kind: entry.kind,
          label: entry.label,
          value: entry.value,
          symbol: entry.symbol,
          line: entry.line,
          symbolKind: entry.symbolKind,
        },
      })
    }
    input.value = removeMentionFragment(input.value, fragment)
    resetMention()
    input.focus()
    try {
      input.setSelectionRange(fragment.start, fragment.start)
    } catch (e) {
      // Sem seleção disponível: o cursor fica onde o textarea o puser.
    }
    autosize()
    updateSend()
    renderSlashMenu()
    return true
  }
  // mousedown (não click) com preventDefault: escolhe sem perder o foco do input.
  mentionMenu.addEventListener("mousedown", (e) => {
    const item = e.target.closest ? e.target.closest(".mention-item") : null
    if (!item) return
    e.preventDefault()
    const idx = Number(item.dataset.mentionIndex)
    chooseMention(Number.isFinite(idx) ? idx : item.dataset.filePath || "")
  })
  function autosize() {
    input.style.height = "auto"
    input.style.height = Math.min(input.scrollHeight, 160) + "px"
  }
  sendBtn.addEventListener("click", () => (S.busy ? post({ type: "abort" }) : send()))
  input.addEventListener("input", () => {
    // A entrada no modo shell (T48) acontece no keydown, antes de o `!`
    // entrar no texto; aqui só se mantêm os menus fechados no modo.
    autosize()
    updateSend()
    S.slashIndex = 0
    if (S.slashDismissedFor !== null && input.value !== S.slashDismissedFor) S.slashDismissedFor = null
    if (S.shellMode) {
      slashMenu.classList.add("hidden")
      slashMenu.textContent = ""
      hideMentionMenu()
    } else {
      renderSlashMenu()
      updateMentionMenu()
    }
  })
  input.addEventListener("blur", () => closeMentionMenu())
  input.addEventListener("focus", () => updateMentionMenu())
  input.addEventListener("click", () => updateMentionMenu())
  input.addEventListener("keyup", (e) => {
    if (e.isComposing) return
    // Mover o cursor (sem escrever) pode entrar/sair de um fragmento @…
    if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"].includes(e.key)) {
      updateMentionMenu()
    }
  })
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return
    // Modo shell (T48): Esc sai do modo (sem parar o agente); Backspace
    // com o input vazio também sai. Os menus de slash/@ não abrem aqui.
    if (S.shellMode && e.key === "Escape" && !S.busy) {
      e.preventDefault()
      exitShellMode()
      return
    }
    if (S.shellMode && e.key === "Backspace" && input.value === "") {
      e.preventDefault()
      exitShellMode()
      return
    }
    // `!` como primeiro carácter de um composer vazio entra no modo shell
    // (T48): o `!` não fica no texto e o chip aparece. Um segundo `!`
    // logo a seguir (ex.: `!!comando`) não entra — fica texto normal
    // começado por `!` e o `send` trata-o como comando (Copilot).
    if (!S.shellMode && e.key === "!" && input.value === "" && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault()
      applyShellMode(true)
      input.focus()
      return
    }
    // Menu @ primeiro: nunca está aberto ao mesmo tempo que o de slash.
    const mentionMenuVisible = !mentionMenu.classList.contains("hidden")
    if (mentionMenuVisible && e.key === "Escape") {
      e.preventDefault()
      const fragment = currentMention()
      if (fragment) S.mentionDismissedFor = fragment.start
      clearMentionTimer()
      S.mentionPendingQuery = null
      hideMentionMenu()
      return
    }
    const mentions = mentionItems()
    if (mentionMenuVisible && mentions.length && !e.shiftKey) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        const dir = e.key === "ArrowDown" ? 1 : -1
        S.mentionIndex = (S.mentionIndex + dir + mentions.length) % mentions.length
        renderMentionMenu()
        return
      }
      if (e.key === "Enter" || e.key === "Tab" || e.key === " ") {
        // T58/T68: Espaço fecha `@url:<https URL>` e `@browser:<https URL>`
        // (e escolhe o item activo).
        const frag = currentMention()
        const parsedUrl = frag ? parseMentionQueryJs(frag.query) : { kind: "search" }
        if (e.key === " " && parsedUrl.kind !== "url" && parsedUrl.kind !== "browserUrl") {
          // Espaço normal segue para o texto; só fecha o URL.
        } else {
          e.preventDefault()
          chooseMention()
          return
        }
      }
    }
    // T58/T68: `@url:` e `@browser:` fechados com Espaço/Enter mesmo sem
    // menu aberto (a query pode estar a ser escrita sem resposta ainda).
    if ((e.key === " " || e.key === "Enter") && !e.shiftKey) {
      const frag = currentMention()
      if (frag) {
        const parsedUrl = parseMentionQueryJs(frag.query)
        if (parsedUrl.kind === "url" || parsedUrl.kind === "browserUrl") {
          e.preventDefault()
          chooseMention()
          return
        }
      }
    }
    const menuVisible = !slashMenu.classList.contains("hidden")
    if (menuVisible && e.key === "Escape") {
      e.preventDefault()
      S.slashDismissedFor = input.value
      // Menu aberto pelo botão `/` (T35): o rascunho guardado volta ao input
      // e o menu não reabre sozinho sobre ele.
      if (S.slashButtonDraft !== null) {
        input.value = S.slashButtonDraft
        S.slashButtonDraft = null
        S.slashDismissedFor = input.value
        autosize()
        updateSend()
        updateMentionMenu()
      }
      renderSlashMenu()
      return
    }
    const items = slashFiltered()
    if (menuVisible && items && items.length && !e.shiftKey) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        const dir = e.key === "ArrowDown" ? 1 : -1
        S.slashIndex = (S.slashIndex + dir + items.length) % items.length
        renderSlashMenu()
        return
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault()
        chooseSlash()
        return
      }
    }
    if (e.key === "Escape" && S.busy) {
      // Esc no input pára o agente (T18) — também no modo shell (T48):
      // ocupado, Esc pára; livre, Esc sai do modo (tratado acima). Com um
      // menu aberto, o Esc acima já fechou o menu e não pára nada. A
      // extensão limpa também a fila.
      e.preventDefault()
      post({ type: "abort" })
      return
    }
    if (e.key === "ArrowUp" && input.value === "" && S.lastUserText && S.lastUserText.trim()) {
      // ↑ com o input vazio recupera a última mensagem (T18; a mesma regra de
      // `recoverLastMessage` em src/core/queue.ts) e põe o cursor no fim.
      e.preventDefault()
      input.value = S.lastUserText
      autosize()
      updateSend()
      try {
        input.setSelectionRange(input.value.length, input.value.length)
      } catch (err) {
        // Sem seleção disponível: o cursor fica onde o textarea o puser.
      }
      renderSlashMenu()
      updateMentionMenu()
      return
    }
    if (e.key === "Tab" && e.shiftKey) {
      // Cicla o modo de permissão: Perguntar -> Aceitar edições -> Plan -> …
      e.preventDefault()
      applyMode(nextPermissionMode(S.mode), true)
      return
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      // Entrega com o agente ocupado (T55): Enter põe em fila, Ctrl+Enter
      // orienta (steer) e Ctrl+Shift+Enter pára e envia. Livre, as três
      // valem como envio directo (a extensão resolve).
      if (e.ctrlKey && e.shiftKey) send("stopAndSend")
      else if (e.ctrlKey) send("steer")
      else send()
    }
  })

  function setStatus(state, message) {
    const labels = { starting: "A iniciar…", ready: "Pronto", busy: "A trabalhar…", idle: "Pronto" }
    dot.className = "dot " + state
    statusText.textContent = state === "error" ? message || "Erro" : labels[state] || state
    S.busy = state === "busy"
    updateSend()
    renderRedo()
    renderChanges()
    // Editar fica desactivado com o agente ocupado (T54): actualiza os
    // botões já pintados sem recriar as bolhas.
    for (const entry of S.userBlocks.values()) {
      const btn = entry.box.querySelector(".edit-btn")
      if (!btn) continue
      const usable =
        entry.ref.id &&
        entry.ref.id.startsWith("msg_") &&
        !entry.box.classList.contains("editing") &&
        !S.busy
      btn.disabled = !usable
      btn.title = S.busy
        ? "Espera que o agente termine ou pára-o (Esc)"
        : usable
          ? "Editar este pedido e reenviar (desfaz as alterações seguintes)"
          : btn.title
    }
  }

  // ---------- checkpoint revertido (T17) ----------
  // A disponibilidade vem da extensão (`redoAvailable`, alimentado pelo
  // `Session.revert` do servidor); aqui só se mostra/esconde a barra e se
  // desliga o botão enquanto o agente trabalha (a extensão recusa na mesma).
  function renderRedo() {
    redoWrap.classList.toggle("hidden", !S.canRedo)
    redoBtn.disabled = !S.canRedo || S.busy
  }

  // ---------- contexto e custo (T15) ----------
  // O cálculo vive na extensão (src/core/contextUsage.ts); aqui só se pinta o
  // label já formatado e se mostra o botão quando o aviso vem ligado (>= 80%).
  function renderUsage(usage) {
    if (!usage || !usage.label || !(usage.tokensUsed > 0 || usage.totalCost > 0)) {
      usageText.textContent = ""
      usageWrap.classList.add("hidden")
      usageWrap.classList.remove("warning")
      compactBtn.classList.add("hidden")
      return
    }
    usageText.textContent = usage.label
    usageWrap.classList.remove("hidden")
    usageWrap.classList.toggle("warning", !!usage.warning)
    compactBtn.classList.toggle("hidden", !usage.warning)
  }

  // ---------- scroll ----------
  function nearBottom() {
    return list.scrollHeight - list.scrollTop - list.clientHeight < 60
  }
  function scrollEnd() {
    list.scrollTop = list.scrollHeight
  }
  function withScroll(fn) {
    const stick = nearBottom()
    fn()
    if (stick) scrollEnd()
  }

  // ---------- procura na conversa: motor (T49) ----------
  // Varre os nós de texto do transcript (`list`), encontra os intervalos
  // com `findMatchesJs` e parte cada nó com `<mark>` por APIs do DOM
  // (nunca `innerHTML`). Um match dentro de um detalhe recolhido expande-o:
  // `<details>` de reasoning abre, uma tool recolhida expande-se pelo seu
  // clique no botão da linha, e um bloco /tools|skills|diff com linhas
  // ocultas mostra-as. Limpar desfaz todos os `<mark>` e junta os textos.
  function findRoot() {
    return list
  }
  function findIsInFindBar(node) {
    let el = node && node.nodeType === 1 ? node : node && node.parentElement
    while (el && el !== document.body) {
      if (el === findWrap) return true
      el = el.parentElement
    }
    return false
  }
  function findTextNodes(root) {
    const out = []
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue) return NodeFilter.FILTER_REJECT
        if (node.parentElement && node.parentElement.closest && node.parentElement.closest("mark.find-hit")) return NodeFilter.FILTER_REJECT
        if (findIsInFindBar(node)) return NodeFilter.FILTER_REJECT
        return NodeFilter.FILTER_ACCEPT
      },
    })
    let n
    while ((n = walker.nextNode())) out.push(n)
    return out
  }
  function findExpandAncestors(el) {
    if (!el || el === document.body) return
    let cur = el.parentElement
    while (cur && cur !== document.body) {
      if (cur.tagName === "DETAILS" && !cur.open) {
        cur.open = true
      }
      if (cur.classList && cur.classList.contains("part") && cur.classList.contains("tool")) {
        const entry = partEntryForEl(cur)
        if (entry && !S.toolExpanded.has(entry.part.id)) {
          S.toolExpanded.add(entry.part.id)
          renderPart(entry)
          relayoutReadingGroups(entry.part.messageID)
        }
      }
      if (cur.classList && cur.classList.contains("hidden")) {
        // Linhas ocultas de blocos colapsáveis (/tools, /skills, diffs):
        // mostrar o corpo basta — o botão correspondente já anuncia aberto
        // no próximo render; aqui limpa-se só o `hidden` deste nó.
        cur.classList.remove("hidden")
        const head = cur.parentElement && cur.parentElement.querySelector
          ? cur.parentElement.querySelector("button[aria-expanded]")
          : null
        if (head) head.setAttribute("aria-expanded", "true")
      }
      if (cur.classList && cur.classList.contains("inline-diff")) {
        for (const b of cur.querySelectorAll(".inline-diff-more")) b.classList.add("hidden")
      }
      cur = cur.parentElement
    }
  }
  function partEntryForEl(el) {
    for (const e of S.parts.values()) {
      if (e && e.el === el) return e
    }
    return null
  }
  function findWrapNode(textNode, start, end) {
    const text = textNode.nodeValue
    const before = text.slice(0, start)
    const hit = text.slice(start, end)
    const after = text.slice(end)
    const parent = textNode.parentNode
    const mark = document.createElement("mark")
    mark.className = "find-hit"
    mark.textContent = hit
    if (before) parent.insertBefore(document.createTextNode(before), textNode)
    parent.insertBefore(mark, textNode)
    if (after) parent.insertBefore(document.createTextNode(after), textNode)
    parent.removeChild(textNode)
    return mark
  }
  function clearFindHighlights() {
    const f = S.find
    f.marks = []
    f.current = -1
    const root = findRoot()
    if (!root) return
    const marks = [...root.querySelectorAll("mark.find-hit")]
    for (const m of marks) {
      const parent = m.parentNode
      if (!parent) continue
      parent.replaceChild(document.createTextNode(m.textContent || ""), m)
      parent.normalize()
    }
  }
  function findUpdateCounter() {
    const total = S.find.marks.length
    findCounter.textContent = findCounterJs(S.find.current, total)
    findPrevBtn.disabled = total === 0
    findNextBtn.disabled = total === 0
  }
  function findSetHint(text) {
    if (text) {
      findHint.textContent = text
      findHint.classList.remove("hidden")
    } else {
      findHint.textContent = ""
      findHint.classList.add("hidden")
    }
  }
  function findActivate(index, focusInput) {
    const f = S.find
    const marks = f.marks
    for (let i = 0; i < marks.length; i++) marks[i].classList.toggle("current", i === index)
    f.current = index
    findUpdateCounter()
    const mark = marks[index]
    if (mark) {
      mark.scrollIntoView({ block: "center" })
      if (focusInput) findInput.focus()
    }
  }
  function findGo(dir) {
    const total = S.find.marks.length
    if (total === 0) {
      runFind()
      return
    }
    const idx = dir > 0 ? findNextIndexJs(S.find.current, total) : findPrevIndexJs(S.find.current, total)
    findActivate(idx, false)
    findInput.focus()
  }
  function runFind() {
    const f = S.find
    clearFindHighlights()
    findSetHint(null)
    if (!findWrap.classList.contains("hidden") === false) return
    const root = findRoot()
    if (!root) return
    const nodes = findTextNodes(root)
    const texts = nodes.map((n) => n.nodeValue || "")
    const res = findMatchesJs(texts, f.query, {
      caseSensitive: f.caseSensitive,
      wholeWord: f.wholeWord,
      regex: f.regex,
    })
    if (res.hint) findSetHint(res.hint)
    if (!res.matches.length) {
      findUpdateCounter()
      return
    }
    // De trás para a frente: partir um nó não invalida os intervalos dos
    // nós anteriores nem os offsets dos anteriores no mesmo nó.
    const marks = []
    const byIndex = res.matches.slice().sort((a, b) => b.index - a.index || b.start - a.start)
    for (const m of byIndex) {
      const node = nodes[m.index]
      if (!node || !node.parentNode) continue
      const mark = findWrapNode(node, m.start, m.end)
      marks.unshift(mark)
    }
    f.marks = marks
    // Expandir colapsados pode remontar partes (tools): os marks já criados
    // nos nós de texto sobrevivem à remontagem quando o nó é reutilizado;
    // os que caírem são repostos por uma segunda passagem sobre o texto
    // expandido — só enquanto ainda não há marks visíveis a perder.
    for (const mark of marks) findExpandAncestors(mark)
    const stillConnected = marks.filter((m) => m.isConnected)
    if (stillConnected.length < marks.length) {
      clearFindHighlights()
      const again = findTextNodes(root)
      const res2 = findMatchesJs(
        again.map((n) => n.nodeValue || ""),
        f.query,
        { caseSensitive: f.caseSensitive, wholeWord: f.wholeWord, regex: f.regex },
      )
      const byIndex2 = res2.matches.slice().sort((a, b) => b.index - a.index || b.start - a.start)
      const marks2 = []
      for (const m of byIndex2) {
        const node = again[m.index]
        if (!node || !node.parentNode) continue
        marks2.unshift(findWrapNode(node, m.start, m.end))
      }
      f.marks = marks2
      for (const mark of marks2) findExpandAncestors(mark)
      f.marks = marks2.filter((m) => m.isConnected)
    } else {
      f.marks = stillConnected
    }
    f.current = -1
    if (f.marks.length) findActivate(0, false)
    else findUpdateCounter()
  }
  function openFind() {
    clearFindHighlights()
    findWrap.classList.remove("hidden")
    S.find.open = true
    const sel = window.getSelection ? String(window.getSelection()) : ""
    if (sel && sel.trim() && document.activeElement !== findInput) {
      findInput.value = sel
      S.find.query = sel
    }
    findInput.focus()
    if (findInput.value) {
      try {
        findInput.setSelectionRange(0, findInput.value.length)
      } catch (e) {
        // Sem seleção disponível: o cursor fica onde o input o puser.
      }
    }
    runFind()
  }
  function closeFind() {
    clearFindHighlights()
    findSetHint(null)
    findWrap.classList.add("hidden")
    S.find.open = false
    input.focus()
  }
  function findNavigate(action) {
    if (action === "find") {
      if (S.find.open) {
        findInput.focus()
        if (findInput.value) {
          try {
            findInput.setSelectionRange(0, findInput.value.length)
          } catch (e) {
            // Sem seleção: nada a fazer.
          }
        }
      } else {
        openFind()
      }
      return
    }
    if (action === "findNext" || action === "findPrevious") {
      if (!S.find.open) openFind()
      findGo(action === "findNext" ? 1 : -1)
      return
    }
    if (action === "promptPrevious" || action === "promptNext") {
      jumpPrompt(action === "promptNext" ? 1 : -1)
      return
    }
    if (action === "codePrevious" || action === "codeNext") {
      jumpCodeBlock(action === "codeNext" ? 1 : -1)
    }
  }
  function findAnchorOf(el) {
    // Posição do elemento no transcript, para saltar a partir daqui.
    const all = [...findRoot().querySelectorAll(".msg, .codeblock")]
    return Math.max(0, all.indexOf(el.closest(".msg, .codeblock") || el))
  }
  function findScrollTo(el) {
    if (!el) return
    el.scrollIntoView({ block: "center" })
    el.classList.add("find-flash")
    setTimeout(() => el.classList.remove("find-flash"), 900)
  }
  function jumpPrompt(dir) {
    const prompts = [...findRoot().querySelectorAll(".msg.user")]
    if (!prompts.length) return
    // Referência: a bolha focada/visível mais próxima do topo da lista.
    let ref = -1
    const ae = document.activeElement
    if (ae && ae !== document.body && list.contains(ae)) {
      const box = ae.closest(".msg.user")
      if (box) ref = prompts.indexOf(box)
    }
    if (ref < 0) {
      // Sem foco dentro de uma bolha: a última cujo topo já passou pelo
      // meio da viewport da lista.
      const mid = list.scrollTop + list.clientHeight / 2
      for (let i = 0; i < prompts.length; i++) {
        if (prompts[i].offsetTop <= mid) ref = i
      }
    }
    const idx = stepAnchorJs(ref, prompts.length, dir)
    if (idx >= 0) findScrollTo(prompts[idx])
  }
  function jumpCodeBlock(dir) {
    const blocks = [...findRoot().querySelectorAll(".codeblock")]
    if (!blocks.length) return
    let ref = -1
    const ae = document.activeElement
    if (ae && ae !== document.body && list.contains(ae)) {
      const box = ae.closest(".codeblock")
      if (box) ref = blocks.indexOf(box)
    }
    if (ref < 0) {
      const mid = list.scrollTop + list.clientHeight / 2
      for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].offsetTop <= mid) ref = i
      }
    }
    const idx = stepAnchorJs(ref, blocks.length, dir)
    if (idx >= 0) findScrollTo(blocks[idx])
  }
  // Teclas globais da webview (T49): Ctrl/Cmd+F abre a barra — o atalho da
  // extensão (`opencodeChat.view.focus` + navigate find) cobre a sidebar
  // quando o foco está fora; estando dentro, este ouve primeiro.
  document.addEventListener("keydown", (e) => {
    if (e.isComposing) return
    const mod = e.ctrlKey || e.metaKey
    if (mod && !e.altKey && (e.key === "f" || e.key === "F")) {
      e.preventDefault()
      if (S.find.open) {
        findInput.focus()
        if (findInput.value) {
          try {
            findInput.setSelectionRange(0, findInput.value.length)
          } catch (err) {
            // Sem seleção: nada.
          }
        }
      } else {
        openFind()
      }
      return
    }
    if (e.key === "F3") {
      e.preventDefault()
      if (!S.find.open) openFind()
      findGo(e.shiftKey ? -1 : 1)
      return
    }
    if (e.key === "Escape" && S.find.open && document.activeElement !== findInput) {
      const inFind = findWrap.contains(document.activeElement)
      if (!inFind) {
        e.preventDefault()
        closeFind()
      }
    }
  })

  // ---------- chips ----------
  function renderChips(chips, target) {
    target.textContent = ""
    for (const c of chips) {
      const p = h("span", "chip " + c.kind)
      if (c.kind === "image" && typeof c.thumb === "string" && c.thumb.startsWith("data:image/")) {
        const img = h("img", "chip-thumb")
        img.src = c.thumb
        img.alt = c.label
        p.title = c.label
        p.append(img)
      } else {
        // T58: ícone de categoria (pasta/símbolo/terminal/problemas/URL).
        const icon = h("span", "chip-icon", chipIconJs(c.kind))
        icon.setAttribute("aria-hidden", "true")
        p.append(icon)
      }
      p.append(h("span", "chip-label", c.label))
      if (target === chipsRow) {
        const x = h("button", "chip-x", "×")
        x.type = "button"
        x.title = "Remover"
        x.setAttribute("aria-label", "Remover " + c.label)
        x.addEventListener("click", () => post({ type: "removeChip", id: c.id }))
        p.append(x)
      }
      target.append(p)
    }
  }

  // ---------- imagens (T51) ----------
  // Colar (Ctrl+V) ou largar imagens em qualquer ponto do chat. Limites
  // duplicados de src/core/attachments.ts; a extensão volta a validar e
  // responde com o chip em `chips`.
  const IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"]
  const IMAGE_MAX_BYTES = 5 * 1024 * 1024
  function attachImages(files) {
    for (const file of files) {
      if (!IMAGE_MIMES.includes(file.type)) {
        notice("error-notice", "Formato de imagem não suportado. Usa PNG, JPEG, GIF ou WebP.")
        continue
      }
      if (file.size > IMAGE_MAX_BYTES) {
        notice("error-notice", "Imagem demasiado grande: o máximo é 5 MB.")
        continue
      }
      S.imagesReading++
      const reader = new FileReader()
      reader.onload = () => {
        const url = String(reader.result)
        post({
          type: "attachImage",
          mime: file.type,
          filename: file.name || "",
          dataBase64: url.slice(url.indexOf(",") + 1),
        })
        // Conta já: um envio antes da resposta `chips` não é dado como vazio.
        S.images++
      }
      reader.onerror = () => notice("error-notice", "Não foi possível ler a imagem.")
      reader.onloadend = () => {
        S.imagesReading--
        updateSend()
        if (S.imagesReading === 0 && S.sendAfterImages) {
          S.sendAfterImages = false
          const d = S.sendAfterImagesDelivery
          S.sendAfterImagesDelivery = undefined
          send(d)
        }
      }
      reader.readAsDataURL(file)
    }
  }
  const imageFiles = (data) => [...((data && data.files) || [])].filter((f) => f.type.startsWith("image/"))
  document.addEventListener("paste", (e) => {
    const files = imageFiles(e.clipboardData)
    // Word/Excel copiam texto e uma imagem dele: aí vale o texto.
    if (!files.length || e.clipboardData.types.includes("text/plain")) return
    e.preventDefault()
    attachImages(files)
    input.focus()
  })
  document.addEventListener("dragover", (e) => {
    if (e.dataTransfer && [...e.dataTransfer.types].includes("Files")) e.preventDefault()
  })
  document.addEventListener("drop", (e) => {
    const files = imageFiles(e.dataTransfer)
    if (!files.length) return
    e.preventDefault()
    attachImages(files)
    input.focus()
  })
  // O OpenCode deita fora as imagens dos modelos que não as declaram: avisa
  // antes do envio. Sem informação do modelo (`images` ausente) não avisa.
  function updateImageWarning() {
    const old = chipsRow.querySelector(".image-warning")
    if (old) old.remove()
    const option = S.models.find((o) => o && o.modelID === S.model)
    if (chipsRow.querySelector(".chip.image") && option && option.images === false) {
      chipsRow.append(h("span", "image-warning", "⚠ Este modelo não está configurado para ler imagens."))
    }
  }

  // ---------- contexto implícito (T21) ----------
  // A sugestão vem da extensão (`implicitContext`): ficheiro activo, ou a
  // selecção activa que o substitui. O chip é um botão esbatido — nada é
  // enviado com a próxima mensagem enquanto não for clicado; o clique só
  // pede a activação (`activateImplicitContext`, sem caminho nem texto) e a
  // extensão responde com o chip explícito em `chips` e a sugestão a `null`.
  function renderImplicitContext() {
    const s = S.implicitContext
    const valid =
      s && typeof s.label === "string" && s.label && (s.kind === "file" || s.kind === "selection")
    if (!valid) {
      implicitRow.textContent = ""
      implicitRow.classList.add("hidden")
      return
    }
    implicitRow.textContent = ""
    const btn = h("button", "chip implicit-chip " + s.kind)
    btn.type = "button"
    btn.title =
      s.kind === "selection"
        ? "Seleção no editor (contexto implícito) — clica para adicionar à próxima mensagem"
        : "Ficheiro ativo (contexto implícito) — clica para adicionar à próxima mensagem"
    btn.setAttribute("aria-label", "Adicionar contexto implícito: " + s.label)
    btn.append(h("span", "chip-label", s.label), h("span", "implicit-hint", "+"))
    btn.addEventListener("click", () => post({ type: "activateImplicitContext" }))
    implicitRow.append(btn)
    implicitRow.classList.remove("hidden")
  }

  // ---------- lista de tarefas ----------
  // Rótulos e filtro duplicados de src/core/todos.ts (JS puro sem imports):
  // as `cancelled` não se mostram; o cabeçalho conta concluídas/total visível.
  const TODO_LABELS = { pending: "Pendente", in_progress: "Em curso", completed: "Concluída", cancelled: "Cancelada" }
  const TODO_ICONS = { pending: "○", in_progress: "◐", completed: "✓", cancelled: "×" }
  function renderTodos() {
    const todos = (S.todos || []).filter((t) => t && typeof t.content === "string" && t.status !== "cancelled")
    if (!todos.length) {
      todosWrap.textContent = ""
      todosWrap.classList.add("hidden")
      return
    }
    const done = todos.filter((t) => t.status === "completed").length
    todosWrap.textContent = ""
    const details = h("details", "todos-details")
    details.open = S.todosOpen
    details.addEventListener("toggle", () => {
      S.todosOpen = details.open
    })
    details.append(h("summary", "todos-head", "Tarefas · " + done + "/" + todos.length + " concluídas"))
    const ul = h("ul", "todo-list")
    for (const t of todos) {
      const status = TODO_LABELS[t.status] ? t.status : "pending"
      const li = h("li", "todo-item " + status)
      li.append(h("span", "todo-icon", TODO_ICONS[status]))
      li.append(h("span", "todo-content", t.content))
      if (t.priority === "high") li.append(h("span", "todo-priority", "alta"))
      li.append(h("span", "todo-status-label", TODO_LABELS[status]))
      ul.append(li)
    }
    details.append(ul)
    todosWrap.append(details)
    todosWrap.classList.remove("hidden")
  }

  // ---------- alterações da sessão (T20) ----------
  // A lista vem da extensão (`fileChanges`, do `session.diff` do servidor):
  // aqui só se pinta caminho e +/-, com as três acções. "Ver diff" abre o
  // diff na extensão; "Manter" tira da lista; "Desfazer" repõe o conteúdo
  // de antes só desse ficheiro (a extensão confirma antes de escrever).
  function renderChanges() {
    // T69: keep keyboard focus on the same file's checkbox when the DOM
    // is rebuilt (a checkbox click republishes the list).
    const activeEl = document.activeElement
    const focusFile =
      activeEl && activeEl.classList && activeEl.classList.contains("change-reviewed")
        ? activeEl.getAttribute("data-file")
        : null
    const items = (Array.isArray(S.changes) ? S.changes : []).filter(
      (it) => it && typeof it.file === "string" && it.file,
    )
    if (!items.length) {
      changesWrap.textContent = ""
      changesWrap.classList.add("hidden")
      return
    }
    changesWrap.textContent = ""
    let totalAdd = 0
    let totalDel = 0
    let reviewedCount = 0
    for (const it of items) {
      totalAdd += typeof it.additions === "number" && it.additions > 0 ? Math.floor(it.additions) : 0
      totalDel += typeof it.deletions === "number" && it.deletions > 0 ? Math.floor(it.deletions) : 0
      if (it.reviewed === true) reviewedCount++
    }
    // Barra do working set (T37, substitui o painel "Alterações" do T20):
    // uma linha recolhível por cima do compositor com os totais e as
    // acções sobre tudo; a lista por ficheiro só aparece ao expandir.
    const bar = h("div", "working-set-bar")
    const headRow = h("div", "working-set-head")
    const toggle = h("button", "working-set-title")
    toggle.type = "button"
    toggle.setAttribute("aria-expanded", String(S.changesOpen))
    toggle.title = S.changesOpen ? "Recolher a lista de alterações" : "Expandir a lista de alterações"
    toggle.append(
      h(
        "span",
        "working-set-label",
        items.length + (items.length === 1 ? " ficheiro alterado" : " ficheiros alterados"),
      ),
    )
    const totals = h("span", "change-stats working-set-totals")
    totals.append(h("span", "change-add", "+" + totalAdd), h("span", "change-del", "−" + totalDel))
    toggle.append(totals)
    if (reviewedCount > 0) {
      toggle.append(h("span", "change-reviewed-count", reviewedCount + " de " + items.length + " revistos"))
    }
    toggle.addEventListener("click", () => {
      S.changesOpen = !S.changesOpen
      renderChanges()
    })
    const viewAllBtn = h("button", "btn secondary working-set-action", "Ver todas")
    viewAllBtn.type = "button"
    viewAllBtn.title = "Ver todas as alterações da sessão"
    viewAllBtn.addEventListener("click", () => post({ type: "viewAllChanges" }))
    const keepAllBtn = h("button", "btn secondary working-set-action", "Manter tudo")
    keepAllBtn.type = "button"
    keepAllBtn.title = "Tirar todos os ficheiros da lista, sem desfazer nada"
    keepAllBtn.addEventListener("click", () => post({ type: "keepAllFileChanges" }))
    const undoAllBtn = h("button", "btn danger working-set-action", "Desfazer tudo")
    undoAllBtn.type = "button"
    undoAllBtn.title = "Repor o conteúdo anterior de todos os ficheiros (pede confirmação)"
    undoAllBtn.disabled = S.busy
    undoAllBtn.addEventListener("click", () => post({ type: "undoAllFileChanges" }))
    const headActions = h("span", "working-set-actions")
    headActions.append(viewAllBtn, keepAllBtn, undoAllBtn)
    if (typeof S.diffCommentsCount === "number" && S.diffCommentsCount > 0) {
      const sendCommentsBtn = h(
        "button",
        "btn secondary working-set-action",
        "Enviar comentários (" + S.diffCommentsCount + ")",
      )
      sendCommentsBtn.type = "button"
      sendCommentsBtn.title = "Enviar os comentários dos diffs ao agente"
      sendCommentsBtn.addEventListener("click", () => post({ type: "sendDiffComments" }))
      headActions.append(sendCommentsBtn)
    }
    headRow.append(toggle, headActions)
    bar.append(headRow)
    if (S.changesOpen) {
      // T69: test files grouped at the end under "Testes" — only when
      // there are test files AND other files. `isTest` is decided in the
      // extension; this only renders the flag.
      const others = items.filter((it) => it.isTest !== true)
      const tests = items.filter((it) => it.isTest === true)
      const renderItem = (it) => {
        const add = typeof it.additions === "number" && it.additions > 0 ? Math.floor(it.additions) : 0
        const del = typeof it.deletions === "number" && it.deletions > 0 ? Math.floor(it.deletions) : 0
        const reviewed = it.reviewed === true
        const li = h("li", reviewed ? "change-item change-item-reviewed" : "change-item")
        // T69: reviewed files collapse — checkbox, stats and name only.
        const checkbox = h("input", "change-reviewed")
        checkbox.type = "checkbox"
        checkbox.checked = reviewed
        checkbox.setAttribute("aria-label", "Revisto: " + it.file)
        checkbox.setAttribute("data-file", it.file)
        checkbox.title = "Revisto"
        checkbox.addEventListener("change", () => {
          post({ type: "setFileReviewed", file: it.file, reviewed: checkbox.checked === true })
        })
        li.append(checkbox)
        const stats = h("span", "change-stats")
        stats.append(h("span", "change-add", "+" + add), h("span", "change-del", "-" + del))
        li.append(stats)
        if (reviewed) {
          li.append(h("span", "change-file", it.file))
          return li
        }
        const actions = h("span", "change-actions")
        const viewBtn = h("button", "btn secondary change-action", "Ver diff")
        viewBtn.type = "button"
        viewBtn.title = "Ver o antes e o depois deste ficheiro"
        viewBtn.addEventListener("click", () => post({ type: "viewFileDiff", file: it.file }))
        const keepBtn = h("button", "btn secondary change-action", "Manter")
        keepBtn.type = "button"
        keepBtn.title = "Tirar da lista, sem desfazer a alteração"
        keepBtn.addEventListener("click", () => post({ type: "keepFileChange", file: it.file }))
        const undoBtn = h("button", "btn danger change-action", "Desfazer")
        undoBtn.type = "button"
        // Undo desactivado quando o patch já não bate no ficheiro actual (a
        // extensão marca-o com `undoDisabled`): o título traz a explicação.
        const undoConflicts = it.undoDisabled === true
        undoBtn.title = undoConflicts
          ? "o ficheiro mudou depois do agente"
          : "Repor o conteúdo anterior deste ficheiro (pede confirmação)"
        undoBtn.disabled = S.busy || undoConflicts
        undoBtn.addEventListener("click", () => post({ type: "undoFileChange", file: it.file }))
        actions.append(viewBtn, keepBtn, undoBtn)
        if (it.isNew === true) li.append(h("span", "inline-diff-new", "novo"))
        li.append(h("span", "change-file", it.file), actions)
        return li
      }
      const ul = h("ul", "change-list")
      for (const it of others) ul.append(renderItem(it))
      if (tests.length > 0 && others.length > 0) {
        const sub = h("li", "change-tests-heading")
        sub.append(h("span", "change-tests-label", "Testes"))
        ul.append(sub)
      }
      for (const it of tests) ul.append(renderItem(it))
      bar.append(ul)
    }
    changesWrap.append(bar)
    changesWrap.classList.remove("hidden")
    // T69: restore focus to the same file's checkbox after the repaint.
    if (focusFile) {
      const again = changesWrap.querySelector('.change-reviewed[data-file="' + CSS.escape(String(focusFile)) + '"]')
      if (again && typeof again.focus === "function") again.focus()
    }
  }

  // ---------- fila de mensagens (T18/T55) ----------
  // A lista vem da extensão (`queueChanged`, substitui a anterior) e é ela
  // quem a guarda; aqui só se pinta, com um botão de remover por mensagem
  // (`removeQueued`). Os chips de cada item são a fotografia do envio.
  // Com a fila pausada por um erro (revisão T18) o cabeçalho diz "Fila
  // pausada" com o número de mensagens e oferece "Retomar fila"
  // (`resumeQueue`) e "Limpar" (`clearQueue`); enviar à mão retoma sem botão.
  // T55: cada item tem "Enviar agora" (steer, `sendQueuedNow`) e "Editar"
  // (devolve texto/chips ao compositor, `editQueued` → `queuedEdit`); a
  // alça (⋮⋮) arrasta o item para outra posição (`reorderQueued`). O arrasto
  // é por rato/ponto de toque: a ordem também se muda com teclado? Não —
  // Enviar agora/Editar são os caminhos acessíveis equivalentes.
  let queueDragID = null
  function renderQueue() {
    const items = (Array.isArray(S.queue) ? S.queue : []).filter(
      (it) => it && typeof it.id === "string" && typeof it.text === "string",
    )
    if (!items.length) {
      queueWrap.textContent = ""
      queueWrap.classList.add("hidden")
      return
    }
    queueWrap.textContent = ""
    const headLabel =
      (S.queuePaused ? "Fila pausada · " : "Em fila · ") +
      items.length +
      (items.length === 1 ? " mensagem" : " mensagens")
    const head = h("div", "queue-head")
    head.append(h("span", "queue-head-label", headLabel))
    if (S.queuePaused) {
      const actions = h("span", "queue-actions")
      const resumeBtn = h("button", "btn secondary queue-action", "Retomar fila")
      resumeBtn.type = "button"
      resumeBtn.title = "Retomar a fila pausada e enviar a mensagem seguinte"
      resumeBtn.addEventListener("click", () => post({ type: "resumeQueue" }))
      const clearBtn = h("button", "btn secondary queue-action", "Limpar")
      clearBtn.type = "button"
      clearBtn.title = "Esvaziar a fila pausada"
      clearBtn.addEventListener("click", () => post({ type: "clearQueue" }))
      actions.append(resumeBtn, clearBtn)
      head.append(actions)
    }
    queueWrap.append(head)
    items.forEach((item, index) => {
      const row = h("div", "queue-item")
      row.draggable = true
      row.dataset.queueId = item.id
      row.addEventListener("dragstart", (e) => {
        queueDragID = item.id
        try {
          e.dataTransfer.setData("text/plain", item.id)
          e.dataTransfer.effectAllowed = "move"
        } catch (err) {
          // Sem dataTransfer (arrasto sintético): o id vai na variável.
        }
        row.classList.add("queue-dragging")
      })
      row.addEventListener("dragend", () => {
        queueDragID = null
        row.classList.remove("queue-dragging")
        for (const el of queueWrap.querySelectorAll(".queue-item")) el.classList.remove("queue-drop-before", "queue-drop-after")
      })
      row.addEventListener("dragover", (e) => {
        if (!queueDragID || queueDragID === item.id) return
        e.preventDefault()
        try {
          e.dataTransfer.dropEffect = "move"
        } catch (err) {
          // Sem dataTransfer: só o destaque visual vale.
        }
        const rect = row.getBoundingClientRect()
        const after = e.clientY > rect.top + rect.height / 2
        row.classList.toggle("queue-drop-after", after)
        row.classList.toggle("queue-drop-before", !after)
      })
      row.addEventListener("dragleave", () => {
        row.classList.remove("queue-drop-before", "queue-drop-after")
      })
      row.addEventListener("drop", (e) => {
        e.preventDefault()
        const dragID = queueDragID
        queueDragID = null
        row.classList.remove("queue-drop-before", "queue-drop-after", "queue-dragging")
        if (!dragID || dragID === item.id) return
        const rect = row.getBoundingClientRect()
        const after = e.clientY > rect.top + rect.height / 2
        const toIndex = after ? index + 1 : index
        post({ type: "reorderQueued", id: dragID, toIndex })
      })
      const handle = h("span", "queue-handle", "⋮⋮")
      handle.title = "Arrasta para reordenar"
      handle.setAttribute("aria-hidden", "true")
      const body = h("div", "queue-body")
      body.append(h("span", "queue-text", item.text))
      if (item.chips && item.chips.length) {
        const chips = h("div", "chips inline")
        renderChips(item.chips, chips)
        body.append(chips)
      }
      const actions = h("span", "queue-item-actions")
      const nowBtn = h("button", "btn secondary queue-action", "Enviar agora")
      nowBtn.type = "button"
      nowBtn.title = "Enviar já esta mensagem (orienta o agente a meio da volta)"
      nowBtn.setAttribute("aria-label", "Enviar agora: " + item.text)
      nowBtn.addEventListener("click", () => post({ type: "sendQueuedNow", id: item.id }))
      const editBtn = h("button", "btn secondary queue-action", "Editar")
      editBtn.type = "button"
      editBtn.title = "Tirar da fila e pôr o texto no input para editar"
      editBtn.setAttribute("aria-label", "Editar mensagem em fila: " + item.text)
      editBtn.addEventListener("click", () => post({ type: "editQueued", id: item.id }))
      const x = h("button", "queue-remove", "×")
      x.type = "button"
      x.title = "Remover da fila"
      x.setAttribute("aria-label", "Remover da fila: " + item.text)
      x.addEventListener("click", () => post({ type: "removeQueued", id: item.id }))
      actions.append(nowBtn, editBtn, x)
      row.append(handle, body, actions)
      queueWrap.append(row)
    })
    queueWrap.classList.remove("hidden")
  }

  // ---------- mensagens ----------
  function userMessage(m) {
    // Última mensagem para o ↑ (T18): as bolhas normais contam (ao vivo e do
    // histórico reposto); as invocações de slash ficam de fora, como no envio.
    if (typeof m.text === "string" && m.text.trim() && !m.text.startsWith("/")) S.lastUserText = m.text
    // Reserva do tempo da sessão (T35): sem `sessionTime` da extensão (a
    // mensagem ao vivo chega antes da bolha), a primeira bolha do utilizador
    // marca o início; o histórico reposto é corrigido pelo `sessionTime`
    // que a extensão manda a seguir.
    if (S.sessionStartedAt === undefined && typeof m.text === "string" && m.text.trim() && !m.text.startsWith("/")) {
      S.sessionStartedAt = Date.now()
      updateSessionTime()
    }
    withScroll(() => {
      const box = h("div", "msg user")
      box.append(h("div", "text", m.text))
      if (m.chips && m.chips.length) {
        const row = h("div", "chips inline")
        renderChips(m.chips, row)
        box.append(row)
      }
      // Checkpoint (T17): voltar a este ponto repõe conversa e ficheiros a
      // partir desta mensagem; quem confirma (modal) e valida o id é a
      // extensão. O id vive no bloco (`data-message-id`) e no `ref` partilhado
      // com o mapa de bolhas: nas mensagens enviadas ao vivo começa
      // provisório e o `userMessageID` troca-o pelo real do servidor, por
      // isso o clique lê o valor actual e não um id fechado na criação.
      const ref = { id: typeof m.id === "string" ? m.id : "" }
      if (ref.id) box.dataset.messageId = ref.id
      // Hora local no hover (T50): `createdAt` é o `time.created` do
      // servidor quando conhecido (histórico reposto); ao vivo não vem.
      if (typeof m.createdAt === "number" && Number.isFinite(m.createdAt) && m.createdAt > 0) {
        box.title = formatMessageTime(m.createdAt)
      }
      const actions = h("div", "msg-actions")
      const copyBtn = h("button", "btn secondary copy-user-btn msg-action-btn", "Copiar")
      copyBtn.type = "button"
      copyBtn.title = "Copiar esta mensagem"
      copyBtn.addEventListener("click", () => {
        const messageID = box.dataset.messageId || ref.id
        if (messageID) post({ type: "copyUserMessage", messageID })
      })
      // T64: "Voltar a este ponto" abre o menu de variantes (popover com
      // teclado); cada item posta a sua mensagem com o id actual. O id vive
      // no bloco/ref como nos outros botões; a extensão revalida tudo.
      const revertBtn = h("button", "btn secondary revert-btn msg-action-btn", "Voltar a este ponto")
      revertBtn.type = "button"
      revertBtn.title = "Escolher como voltar a este ponto"
      revertBtn.setAttribute("aria-haspopup", "menu")
      revertBtn.setAttribute("aria-expanded", "false")
      revertBtn.addEventListener("click", () => {
        const messageID = box.dataset.messageId || ref.id
        if (messageID) toggleRewindMenu(revertBtn, messageID, box, ref)
      })
      // T47: ramificar a partir desta mensagem (o ramo fica com o que vem
      // antes dela); a extensão valida o id e oferece abrir num separador
      // ou mudar para o ramo numa notificação.
      const forkBtn = h("button", "btn secondary fork-btn", "Ramificar aqui")
      forkBtn.type = "button"
      forkBtn.title = "Criar um ramo a partir daqui, sem tocar nesta sessão"
      forkBtn.addEventListener("click", () => {
        const messageID = box.dataset.messageId || ref.id
        if (messageID) post({ type: "forkFromMessage", messageID })
      })
      // T54: editar este pedido e reenviar. A mesma guarda visual do
      // revert (id real conhecido, não é invocação de slash); a
      // extensão volta a validar tudo antes de abrir o editor.
      const editable = canEditBubble(m, ref.id)
      const editBtn = h("button", "btn secondary edit-btn msg-action-btn", "Editar")
      editBtn.type = "button"
      editBtn.addEventListener("click", () => {
        const messageID = box.dataset.messageId || ref.id
        if (messageID) post({ type: "editUserMessage", messageID })
      })
      if (!editable) {
        editBtn.disabled = true
        editBtn.title = S.busy
          ? "Espera que o agente termine ou pára-o (Esc)"
          : "Só mensagens com id do servidor podem ser editadas"
      } else if (S.busy) {
        editBtn.disabled = true
        editBtn.title = "Espera que o agente termine ou pára-o (Esc)"
      } else {
        editBtn.title = "Editar este pedido e reenviar (desfaz as alterações seguintes)"
      }
      actions.append(copyBtn, revertBtn, forkBtn, editBtn)
      box.append(actions)
      if (ref.id) S.userBlocks.set(ref.id, { box, ref })
      list.append(box)
    })
  }

  // ---------- menu "Voltar a este ponto" (T64) ----------
  // Cópia das regras puras de src/core/checkpoints.ts (`checkpointMenuModel`,
  // `hasCodeChangesFromMessage` implícito via `S.changes`): o webview é JS
  // puro sem imports. Manter em sincronia com a cópia da extensão.
  // Um menu de cada vez: fechar o anterior devolve o foco ao botão dele.
  let rewindMenu = null
  function checkpointMenuItems(messageID) {
    const hasServerID = typeof messageID === "string" && messageID.startsWith("msg_")
    // Aproximação visual: há ficheiros alterados visíveis nesta sessão.
    // A extensão volta a derivar a lista exacta por mensagem antes de agir.
    const hasCodeChanges = Array.isArray(S.changes) && S.changes.length > 0
    const busyReason = "Espera que o agente termine ou para-o primeiro."
    const noIDReason = "Só mensagens com id do servidor têm ponto de retorno."
    const noCodeReason = "Nenhuma alteração de ficheiros a partir desta mensagem."
    const item = (variant, label, description, codeOnly) => {
      let reason = null
      if (!hasServerID) reason = noIDReason
      else if (S.busy) reason = busyReason
      else if (codeOnly && !hasCodeChanges) reason = noCodeReason
      return { variant, label, description, enabled: !reason, disabledReason: reason || undefined }
    }
    return [
      item("codeAndConversation", "Código e conversa", "Repõe a conversa e os ficheiros antes desta mensagem", false),
      item("conversationOnly", "Só a conversa", "Volta a conversa a este ponto; os ficheiros ficam como estão", false),
      item("codeOnly", "Só o código", "Desfaz as alterações de ficheiros a partir desta mensagem; a conversa fica", true),
      item("summarizeFromHere", "Resumir a partir daqui", "Ramifica aqui e resume o ramo com o modelo atual", false),
    ]
  }
  function closeRewindMenu(refocus) {
    if (!rewindMenu) return
    const menu = rewindMenu
    rewindMenu = null
    menu.el.remove()
    menu.button.setAttribute("aria-expanded", "false")
    if (refocus) focusFirst(menu.button)
  }
  function toggleRewindMenu(button, messageID, box) {
    if (S.busy) return
    if (rewindMenu && rewindMenu.button === button) {
      closeRewindMenu(true)
      return
    }
    openRewindMenu(button, messageID, box)
  }
  function openRewindMenu(button, messageID, box) {
    closeRewindMenu(false)
    const items = checkpointMenuItems(messageID)
    const pop = h("div", "rewind-menu")
    pop.setAttribute("role", "menu")
    pop.setAttribute("aria-label", "Voltar a este ponto")
    for (const it of items) {
      const row = h("button", "rewind-menu-item")
      row.type = "button"
      row.setAttribute("role", "menuitem")
      row.disabled = !it.enabled
      row.setAttribute("aria-label", it.label + ". " + it.description)
      if (it.disabledReason) row.title = it.disabledReason
      row.append(h("span", "rewind-menu-label", it.label))
      row.append(h("span", "rewind-menu-desc", it.description))
      row.addEventListener("click", () => {
        if (!it.enabled) return
        closeRewindMenu(false)
        postCheckpointVariant(box, button, it.variant)
      })
      pop.append(row)
    }
    // Ancora no botão, dentro da bolha: largura total da bolha (cabe a 270px).
    button.parentElement.append(pop)
    rewindMenu = { el: pop, button, box }
    button.setAttribute("aria-expanded", "true")
    pop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault()
        closeRewindMenu(true)
        return
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault()
        focusRewindItem(e.key === "ArrowDown" ? "next" : "prev")
        return
      }
      if (e.key === "Home" || e.key === "End") {
        e.preventDefault()
        const list2 = [...pop.querySelectorAll(".rewind-menu-item:not(:disabled)")]
        if (list2.length) focusFirst(e.key === "Home" ? list2[0] : list2[list2.length - 1])
        return
      }
      if (e.key === "Enter" || e.key === " ") {
        const active = document.activeElement
        if (active && active !== pop && pop.contains(active) && active.click) {
          e.preventDefault()
          active.click()
        }
      }
    })
    const first = pop.querySelector(".rewind-menu-item:not(:disabled)")
    if (first) focusFirst(first)
  }
  function focusRewindItem(which) {
    if (!rewindMenu) return
    const items = [...rewindMenu.el.querySelectorAll(".rewind-menu-item:not(:disabled)")]
    if (!items.length) return
    const index = items.indexOf(document.activeElement)
    const next =
      index < 0
        ? items[0]
        : which === "next"
          ? items[(index + 1) % items.length]
          : items[(index - 1 + items.length) % items.length]
    focusFirst(next)
  }
  // Os três caminhos novos postam `checkpointVariant` com o id actual da
  // bolha (o `codeAndConversation` continua a ser o `revertToMessage`).
  function postCheckpointVariant(box, button, variant) {
    const entry = S.userBlocks.get(box.dataset.messageId)
    const ref = entry && entry.ref ? entry.ref : null
    const messageID = box.dataset.messageId || (ref && ref.id) || ""
    if (!messageID) return
    // Leitura (T71): voltar a um ponto pode remover o turno a ler.
    stopSpeaking()
    if (variant === "codeAndConversation") {
      post({ type: "revertToMessage", messageID })
    } else {
      post({ type: "checkpointVariant", messageID, variant })
    }
  }
  document.addEventListener("click", (e) => {
    if (!rewindMenu) return
    const target = e.target
    if (target && (rewindMenu.el.contains(target) || rewindMenu.button.contains(target))) return
    closeRewindMenu(false)
  })
  document.addEventListener("keydown", (e) => {
    if (!rewindMenu) return
    if (e.key === "Escape") closeRewindMenu(true)
  })

  // ---------- edição de um pedido anterior (T54) ----------
  // Cópia das regras puras de src/core/checkpoints.ts (`canEditUserMessage`,
  // `editPrefillText`, `editedTextToSend`): o webview é JS puro sem imports.
  // Manter em sincronia com a cópia da extensão.
  function canEditBubble(m, messageID) {
    if (!messageID || typeof messageID !== "string") return false
    const text = typeof m.text === "string" ? m.text : ""
    if (text.trim() === "" || text.startsWith("/")) return false
    // Id provisório (UUID sem `msg_`): ainda sem id real do servidor.
    if (!messageID.startsWith("msg_")) return false
    return !S.busy
  }

  function editPrefillText(text) {
    return typeof text === "string" ? text : ""
  }

  function editedTextToSend(edited) {
    if (typeof edited !== "string") return undefined
    const trimmed = edited.trim()
    return trimmed === "" ? undefined : trimmed
  }

  function openEditEditor(messageID, data) {
    const entry = S.userBlocks.get(messageID)
    if (!entry || !entry.box || !entry.box.isConnected) return
    const box = entry.box
    // Uma edição de cada vez: fechar a anterior sem enviar.
    if (S.editingMessageID && S.editingMessageID !== messageID) {
      const prev = S.userBlocks.get(S.editingMessageID)
      if (prev) closeEditEditor(prev.box)
    }
    S.editingMessageID = messageID
    box.classList.add("editing")
    // Esconder o texto e as acções actuais; o editor substitui-os.
    for (const child of [...box.children]) {
      if (child.classList && child.classList.contains("msg-edit")) continue
      child.hidden = true
    }
    const wrap = h("div", "msg-edit")
    const ta = h("textarea", "msg-edit-input")
    ta.value = editPrefillText(data && data.text)
    ta.rows = Math.min(8, Math.max(2, ta.value.split("\n").length))
    ta.setAttribute("aria-label", "Editar pedido")
    if (data && Array.isArray(data.chips) && data.chips.length) {
      const chipsRow = h("div", "chips inline msg-edit-chips")
      renderChips(data.chips, chipsRow)
      wrap.append(chipsRow)
    }
    if (data && Array.isArray(data.images) && data.images.length) {
      const imgs = h("div", "msg-edit-images")
      for (const img of data.images) {
        if (!img || typeof img.url !== "string" || !img.url.startsWith("data:")) continue
        const im = document.createElement("img")
        im.className = "msg-edit-thumb"
        im.src = img.url
        im.alt = typeof img.filename === "string" ? img.filename : "imagem"
        imgs.append(im)
      }
      if (imgs.children.length) wrap.append(imgs)
    }
    const row = h("div", "msg-edit-actions")
    const resendBtn = h("button", "btn primary msg-edit-resend", "Reenviar")
    resendBtn.type = "button"
    resendBtn.title = "Reenviar com o texto editado (Ctrl+Enter)"
    const cancelBtn = h("button", "btn secondary msg-edit-cancel", "Cancelar")
    cancelBtn.type = "button"
    cancelBtn.title = "Cancelar a edição (Esc)"
    const doResend = () => {
      const text = editedTextToSend(ta.value)
      if (text === undefined) {
        notice("error-notice", "Escreve um texto antes de reenviar.")
        return
      }
      closeEditEditor(box)
      post({
        type: "resendEditedMessage",
        messageID,
        text,
        modelID: S.model,
        agent: S.agent || "build",
      })
    }
    const doCancel = () => closeEditEditor(box)
    resendBtn.addEventListener("click", doResend)
    cancelBtn.addEventListener("click", doCancel)
    ta.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        e.preventDefault()
        doResend()
      } else if (e.key === "Escape") {
        e.preventDefault()
        doCancel()
      }
    })
    row.append(resendBtn, cancelBtn)
    wrap.append(ta, row)
    box.append(wrap)
    try {
      ta.focus()
      ta.setSelectionRange(ta.value.length, ta.value.length)
    } catch {}
  }

  function closeEditEditor(box) {
    if (!box) return
    const wrap = box.querySelector(".msg-edit")
    if (wrap) wrap.remove()
    for (const child of box.children) child.hidden = false
    box.classList.remove("editing")
    if (S.editingMessageID && box.dataset.messageId === S.editingMessageID) S.editingMessageID = null
  }

  // ---------- acções de turno: copiar/marcar e hora (T50) ----------
  function formatMessageTime(at) {
    if (typeof at !== "number" || !Number.isFinite(at) || at <= 0) return ""
    try {
      return new Date(at).toLocaleString("pt-PT")
    } catch {
      return ""
    }
  }

  function isBookmarkedTurn(messageID) {
    return S.bookmarkedIDs.has(messageID)
  }

  function refreshTurnBookmarkUI(messageID) {
    const entry = S.turnActions.get(messageID)
    const block = S.blocks.get(messageID)
    const marked = isBookmarkedTurn(messageID)
    if (block) block.classList.toggle("bookmarked", marked)
    if (!entry) return
    const btn = entry.bookmarkBtn
    if (btn) {
      btn.textContent = marked ? "Desmarcar" : "Marcar"
      btn.title = marked ? "Remover o marcador desta resposta" : "Marcar esta resposta para a encontrar depois"
      btn.setAttribute("aria-pressed", marked ? "true" : "false")
    }
  }

  function ensureTurnActions(messageID) {
    let entry = S.turnActions.get(messageID)
    if (entry && entry.bar.isConnected) return entry
    const block = blockFor(messageID)
    const bar = h("div", "msg-actions turn-actions")
    const copyBtn = h("button", "btn secondary turn-copy-btn msg-action-btn", "Copiar")
    copyBtn.type = "button"
    copyBtn.title = "Copiar esta resposta em Markdown"
    copyBtn.addEventListener("click", () => post({ type: "copyTurn", messageID }))
    const bookmarkBtn = h("button", "btn secondary turn-bookmark-btn msg-action-btn", "Marcar")
    bookmarkBtn.type = "button"
    bookmarkBtn.addEventListener("click", () => post({ type: "toggleBookmark", messageID }))
    // Read aloud (T71): one reading at a time, through the operating
    // system's speechSynthesis; hidden when speech is unavailable
    // (no API or no voices), with a pt-PT notice on click otherwise.
    const speakBtn = h("button", "btn secondary turn-speak-btn msg-action-btn", "Ler em voz alta")
    speakBtn.type = "button"
    speakBtn.title = "Ler esta resposta em voz alta"
    speakBtn.setAttribute("aria-label", "Ler em voz alta")
    speakBtn.setAttribute("aria-pressed", "false")
    speakBtn.addEventListener("click", () => toggleSpeakTurn(messageID))
    bar.append(copyBtn, bookmarkBtn, speakBtn)
    if (!speechAvailable()) speakBtn.classList.add("hidden")
    block.append(bar)
    entry = { bar, copyBtn, bookmarkBtn, speakBtn }
    S.turnActions.set(messageID, entry)
    const createdAt = S.turnCreatedAt.get(messageID)
    if (createdAt !== undefined) block.title = formatMessageTime(createdAt)
    refreshTurnBookmarkUI(messageID)
    refreshSpeakUI(messageID)
    return entry
  }

  // ---------- leitura em voz alta (T71) ----------
  // Text is the raw Markdown of the turn's `text` parts (not the
  // rendered DOM; no reasoning, no tools), converted by the copy of
  // `src/core/voice.ts` above and read in chunks of ≤200 chars with
  // the pt-PT (then pt, then default) voice. One reading at a time:
  // a second click on the same turn, a click on another turn, a new
  // session or a speech error stops it.
  let speechSeq = 0
  // Chromium garbage-collects unreferenced utterances (then `onend`
  // never fires and the button sticks on "Parar leitura"): keep the
  // current utterances referenced here until they end or are cancelled.
  let liveUtterances = []
  function speechSynthesisApi() {
    try {
      return typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : undefined
    } catch (e) {
      return undefined
    }
  }
  let speechVoicesCache = []
  function speechVoices() {
    const api = speechSynthesisApi()
    if (!api || typeof api.getVoices !== "function") return []
    try {
      const voices = api.getVoices()
      if (Array.isArray(voices)) speechVoicesCache = voices
      return speechVoicesCache
    } catch (e) {
      return speechVoicesCache
    }
  }
  function speechAvailable() {
    const api = speechSynthesisApi()
    if (!api) return false
    if (typeof SpeechSynthesisUtterance === "undefined") return false
    return speechVoices().length > 0
  }
  function refreshSpeakUI(messageID) {
    const entry = S.turnActions.get(messageID)
    if (!entry || !entry.speakBtn) return
    const speaking = S.speakingTurnID === messageID
    entry.speakBtn.textContent = speaking ? "Parar leitura" : "Ler em voz alta"
    entry.speakBtn.title = speaking ? "Parar a leitura" : "Ler esta resposta em voz alta"
    entry.speakBtn.setAttribute("aria-label", speaking ? "Parar leitura" : "Ler em voz alta")
    entry.speakBtn.setAttribute("aria-pressed", speaking ? "true" : "false")
    entry.speakBtn.classList.toggle("hidden", !speechAvailable())
  }
  function refreshAllSpeakUI() {
    for (const messageID of S.turnActions.keys()) refreshSpeakUI(messageID)
  }
  function turnRawMarkdown(messageID) {
    const texts = []
    for (const entry of S.parts.values()) {
      if (!entry || !entry.part) continue
      if (entry.part.type !== "text" || entry.part.messageID !== messageID) continue
      if (typeof entry.part.text === "string") texts.push(entry.part.text)
    }
    return texts.join("\n\n")
  }
  function stopSpeaking() {
    speechSeq++
    S.speakingTurnID = ""
    liveUtterances = []
    const api = speechSynthesisApi()
    if (api && typeof api.cancel === "function") {
      try {
        api.cancel()
      } catch (e) {
        // Cancel failing is not worth a notice; the UI already stopped.
      }
    }
    refreshAllSpeakUI()
  }
  function toggleSpeakTurn(messageID) {
    if (typeof messageID !== "string" || messageID === "") return
    if (S.speakingTurnID === messageID) {
      stopSpeaking()
      return
    }
    const api = speechSynthesisApi()
    if (!api || typeof SpeechSynthesisUtterance === "undefined") {
      notice("error-notice", "A leitura em voz alta não está disponível neste ambiente.")
      return
    }
    const voices = speechVoices()
    if (voices.length === 0) {
      notice("error-notice", "Não há vozes de leitura disponíveis neste ambiente.")
      return
    }
    stopSpeaking()
    const text = speechTextFromMarkdownJs(turnRawMarkdown(messageID))
    const chunks = speechChunksJs(text)
    if (chunks.length === 0) {
      notice("error-notice", "Esta resposta não tem texto para ler.")
      return
    }
    const seq = ++speechSeq
    S.speakingTurnID = messageID
    const voice = pickSpeechVoiceJs(voices)
    const utterances = chunks.map((chunk) => {
      const u = new SpeechSynthesisUtterance(chunk)
      u.lang = voice && typeof voice.lang === "string" && voice.lang ? voice.lang : "pt-PT"
      if (voice) u.voice = voice
      u.onend = () => {
        // The last chunk ending (or a cancel landing here) resets the UI.
        if (seq !== speechSeq) return
        if (u === utterances[utterances.length - 1]) {
          speechSeq++
          S.speakingTurnID = ""
          liveUtterances = []
          refreshAllSpeakUI()
        }
      }
      u.onerror = (ev) => {
        if (seq !== speechSeq) return
        speechSeq++
        S.speakingTurnID = ""
        liveUtterances = []
        refreshAllSpeakUI()
        if (!ev || ev.error !== "canceled" && ev.error !== "interrupted") {
          notice("error-notice", "A leitura em voz alta parou com um erro.")
        }
      }
      return u
    })
    liveUtterances = utterances
    refreshAllSpeakUI()
    try {
      for (const u of utterances) api.speak(u)
    } catch (e) {
      speechSeq++
      S.speakingTurnID = ""
      liveUtterances = []
      refreshAllSpeakUI()
      notice("error-notice", "A leitura em voz alta parou com um erro.")
    }
  }
  // Some browsers load voices asynchronously; re-evaluate availability
  // (and the button visibility) when they arrive.
  ;(function watchSpeechVoices() {
    const api = speechSynthesisApi()
    if (!api || typeof api.addEventListener !== "function") return
    api.addEventListener("voiceschanged", () => {
      speechVoices()
      refreshAllSpeakUI()
    })
  })()

  // ---------- ditado por voz (T71): botão e inserção no cursor ----------
  function updateMicState() {
    const recording = S.dictationRecording === true
    micBtn.setAttribute("aria-pressed", recording ? "true" : "false")
    micBtn.title = recording ? "Parar o ditado" : "Ditar por voz"
    micBtn.setAttribute("aria-label", recording ? "Parar o ditado" : "Ditar por voz")
    micBtn.textContent = recording ? "⏹" : "🎤"
    micBtn.classList.toggle("recording", recording)
  }
  function insertDictatedText(raw) {
    const dictated = typeof raw === "string" ? raw : ""
    if (dictated.trim() === "") return
    // Shell mode is KEPT: dictated text becomes a shell command, not a
    // chat message — never switch the mode off here.
    let start = input.value.length
    let end = input.value.length
    try {
      if (typeof input.selectionStart === "number") start = input.selectionStart
      if (typeof input.selectionEnd === "number") end = input.selectionEnd
    } catch (e) {
      // Sem seleção legível: insere no fim, sem tocar no resto.
    }
    if (start < 0 || start > input.value.length) start = input.value.length
    if (end < start || end > input.value.length) end = start
    // Insert at the END of the selection: the selected text survives.
    const before = input.value.slice(0, end)
    const after = input.value.slice(end)
    const insertion = dictatedInsertionJs(before, dictated, after)
    if (insertion === "") return
    input.value = before + insertion + after
    autosize()
    updateSend()
    resetMention()
    renderSlashMenu()
    try {
      input.focus()
      const caret = before.length + insertion.length
      input.setSelectionRange(caret, caret)
    } catch (e) {
      // Sem seleção/foco disponível: o texto fica inserido na mesma.
    }
  }

  function noteTurnCreatedAt(messageID, createdAt) {
    if (typeof createdAt !== "number" || !Number.isFinite(createdAt) || createdAt <= 0) return
    S.turnCreatedAt.set(messageID, createdAt)
    const block = S.blocks.get(messageID)
    if (block) block.title = formatMessageTime(createdAt)
  }

  function applyBookmarks(listIn) {
    const items = (Array.isArray(listIn) ? listIn : []).filter(
      (b) =>
        b &&
        typeof b === "object" &&
        typeof b.messageID === "string" &&
        b.messageID !== "",
    )
    S.bookmarks = items
    S.bookmarkedIDs = new Set(items.map((b) => b.messageID))
    for (const messageID of S.blocks.keys()) refreshTurnBookmarkUI(messageID)
    for (const messageID of S.bookmarkedIDs) {
      if (S.blocks.has(messageID)) refreshTurnBookmarkUI(messageID)
    }
  }

  // ---------- barra de revisão do plano (T56) ----------
  // A última mensagem do assistente em modo Plan com texto ganha esta
  // barra: "Abrir plano", "Implementar", "Rejeitar" — e, depois de o
  // documento ser aberto (`opened`), também "Enviar feedback". O texto
  // do documento untitled nunca é lido aqui: "Implementar" e "Enviar
  // feedback" vão como prompt pela extensão, que os lê do editor; esta
  // vista só manda o pedido com o messageID (a extensão valida contra o
  // histórico). Fica sempre visível (não é hover) — é a acção seguinte
  // do fluxo Plan.
  function renderPlanReview() {
    const bar = planReviewWrap
    const review = S.planReview
    if (!review || typeof review.messageID !== "string" || !review.messageID) {
      bar.textContent = ""
      bar.classList.add("hidden")
      return
    }
    const openBtn = h("button", "btn secondary plan-review-btn", "Abrir plano")
    openBtn.type = "button"
    openBtn.title = "Abrir o plano como documento Markdown editável"
    openBtn.setAttribute("aria-label", "Abrir plano")
    openBtn.addEventListener("click", () => post({ type: "openPlanReview", messageID: review.messageID }))
    bar.textContent = ""
    bar.append(openBtn)
    if (review.opened) {
      const feedbackBtn = h("button", "btn secondary plan-review-btn", "Enviar feedback")
      feedbackBtn.type = "button"
      feedbackBtn.title = "Enviar as alterações e os comentários do documento ao agente, para rever o plano"
      feedbackBtn.addEventListener("click", () =>
        post({ type: "sendPlanFeedback", messageID: review.messageID, modelID: S.model, agent: S.agent || "build" }),
      )
      bar.append(feedbackBtn)
    }
    const implementBtn = h("button", "btn primary plan-review-btn", "Implementar")
    implementBtn.type = "button"
    implementBtn.title = "Sair do Plan e implementar o plano do documento"
    implementBtn.addEventListener("click", () =>
      post({ type: "implementPlan", messageID: review.messageID, modelID: S.model, agent: S.agent || "build" }),
    )
    const rejectBtn = h("button", "btn danger plan-review-btn", "Rejeitar")
    rejectBtn.type = "button"
    rejectBtn.title = "Fechar esta revisão e continuar no Plan"
    rejectBtn.addEventListener("click", () => post({ type: "rejectPlan", messageID: review.messageID }))
    bar.append(implementBtn, rejectBtn)
    bar.classList.remove("hidden")
  }

  // T59: cartão da pergunta lateral (/btw), um por conversa. O corpo usa o
  // mesmo renderMarkdown do texto do assistente (texto escapado, nunca
  // innerHTML com texto do servidor sem escape); o estado busy mostra um
  // indicador, o erro uma linha própria e a auto-recusa um aviso. Tudo
  // textContent, menos o corpo que é o HTML já escapado do renderMarkdown.
  function renderSideQuestion() {
    const card = S.sideQuestion
    if (!card || typeof card !== "object") {
      sideCardWrap.textContent = ""
      sideCardWrap.classList.add("hidden")
      return
    }
    const head = h("div", "side-card-head")
    const titleEl = h("span", "side-card-title", "↳ Pergunta lateral")
    titleEl.title = typeof card.question === "string" ? card.question : ""
    head.append(titleEl)
    if (card.state === "busy") {
      const spin = h("span", "spinner side-card-spinner")
      spin.setAttribute("aria-hidden", "true")
      head.append(spin)
      head.append(h("span", "side-card-busy", "A responder…"))
    }
    const closeBtn = h("button", "btn secondary side-card-close", "Fechar")
    closeBtn.type = "button"
    closeBtn.title = "Fechar a pergunta lateral e apagar a sessão temporária"
    closeBtn.setAttribute("aria-label", "Fechar pergunta lateral")
    closeBtn.addEventListener("click", () => {
      S.sideQuestion = null
      renderSideQuestion()
      post({ type: "dismissSideQuestion" })
    })
    head.append(closeBtn)
    sideCardWrap.textContent = ""
    sideCardWrap.append(head)
    if (typeof card.question === "string" && card.question) {
      sideCardWrap.append(h("div", "side-card-question", card.question))
    }
    const body = h("div", "side-card-body part text")
    const text = typeof card.text === "string" ? card.text : ""
    if (text) renderMarkdown(body, text)
    else if (card.state === "busy") body.append(h("div", "side-card-empty", "A pensar…"))
    sideCardWrap.append(body)
    if (typeof card.reasoning === "string" && card.reasoning) {
      const r = h("div", "side-card-reasoning")
      r.textContent = card.reasoning
      sideCardWrap.append(r)
    }
    if (typeof card.autoRejected === "string" && card.autoRejected) {
      sideCardWrap.append(h("div", "side-card-auto", card.autoRejected))
    }
    if (typeof card.error === "string" && card.error) {
      sideCardWrap.append(h("div", "side-card-error error-notice", card.error))
    }
    sideCardWrap.classList.remove("hidden")
  }

  function scrollToMessage(messageID) {
    if (typeof messageID !== "string" || !messageID) return
    let el = S.blocks.get(messageID) || null
    if (!el) {
      const entry = S.userBlocks.get(messageID)
      if (entry) el = entry.box
    }
    if (!el && typeof list.querySelector === "function") {
      el = list.querySelector('[data-message-id="' + CSS.escape(messageID) + '"]')
    }
    if (!el || typeof el.scrollIntoView !== "function") return
    el.scrollIntoView({ block: "center", behavior: "smooth" })
    el.classList.add("flash-highlight")
    setTimeout(() => el.classList.remove("flash-highlight"), 1500)
  }

  function blockFor(messageID) {
    let b = S.blocks.get(messageID)
    if (!b) {
      b = h("div", "msg assistant")
      b.dataset.messageId = messageID
      S.blocks.set(messageID, b)
      list.append(b)
      ensureTurnActions(messageID)
    }
    return b
  }

  // Envia openFile com as linhas explícitas quando a ref as traz (:42, #L10-20);
  // sem sufixo, a extensão usa só o caminho (e volta a analisar a ref com parseFileRef).
  function postOpenFile(ref) {
    const msg = { type: "openFile", path: ref }
    const m = /(?::|#L)(\d+)(?:-(\d+))?(?::\d+)?$/.exec(ref.trim())
    if (m) {
      msg.startLine = Number(m[1])
      if (m[2] !== undefined) msg.endLine = Number(m[2])
    }
    post(msg)
  }
  function fileLink(path, label) {
    const a = h("button", "file-link", label || path)
    a.type = "button"
    a.title = "Abrir " + path
    a.addEventListener("click", () => postOpenFile(path))
    return a
  }

  // ---------- diff inline no chat (T37) ----------
  // Cópia JS de `diffDisplayRows` em src/core/inlineDiff.ts (o webview é JS
  // puro): preâmbulo `Index:`/`===` ignorado, hunks com números de linha
  // antigo/novo e contexto longo recolhido em linhas `… N linhas …`.
  const INLINE_DIFF_MAX_VISIBLE_ROWS = 30
  const INLINE_DIFF_CONTEXT_KEEP = 3
  function diffDisplayRowsJs(patch) {
    if (typeof patch !== "string" || patch.trim() === "") return []
    const raw = []
    let hunk = -1
    let inHunk = false
    let oldNo = 0
    let newNo = 0
    let oldRemain = 0
    let newRemain = 0
    for (const line of patch.replace(/\r\n/g, "\n").split("\n")) {
      const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line)
      if (m) {
        hunk++
        inHunk = true
        oldNo = Number(m[1])
        newNo = Number(m[3])
        oldRemain = m[2] === undefined ? 1 : Number(m[2])
        newRemain = m[4] === undefined ? 1 : Number(m[4])
        continue
      }
      if (inHunk && oldRemain <= 0 && newRemain <= 0) inHunk = false
      if (!inHunk || line.startsWith("\\")) continue
      if (line.startsWith(" ")) {
        raw.push({ kind: "context", text: line.slice(1), oldNo, newNo, hunk })
        oldNo++
        newNo++
        oldRemain--
        newRemain--
      } else if (line.startsWith("+")) {
        raw.push({ kind: "add", text: line.slice(1), newNo, hunk })
        newNo++
        newRemain--
      } else if (line.startsWith("-")) {
        raw.push({ kind: "delete", text: line.slice(1), oldNo, hunk })
        oldNo++
        oldRemain--
      } else if (line === "") {
        raw.push({ kind: "context", text: "", oldNo, newNo, hunk })
        oldNo++
        newNo++
        oldRemain--
        newRemain--
      }
    }
    const out = []
    const pushGap = (n) => out.push({ kind: "gap", text: "", gapCount: n })
    const pushRow = (r) => {
      const row = { kind: r.kind, text: r.text }
      if (r.oldNo !== undefined) row.oldNo = r.oldNo
      if (r.newNo !== undefined) row.newNo = r.newNo
      out.push(row)
    }
    let i = 0
    while (i < raw.length) {
      let j = i
      while (j < raw.length && raw[j].hunk === raw[i].hunk) j++
      const rows = raw.slice(i, j)
      i = j
      const firstChange = rows.findIndex((r) => r.kind !== "context")
      if (firstChange < 0) {
        for (const r of rows.slice(0, INLINE_DIFF_CONTEXT_KEEP)) pushRow(r)
        if (rows.length > INLINE_DIFF_CONTEXT_KEEP) pushGap(rows.length - INLINE_DIFF_CONTEXT_KEEP)
        continue
      }
      let lastChange = rows.length - 1
      while (rows[lastChange].kind === "context") lastChange--
      const head = rows.slice(0, firstChange)
      if (head.length > INLINE_DIFF_CONTEXT_KEEP) {
        pushGap(head.length - INLINE_DIFF_CONTEXT_KEEP)
        for (const r of head.slice(-INLINE_DIFF_CONTEXT_KEEP)) pushRow(r)
      } else {
        for (const r of head) pushRow(r)
      }
      let k = firstChange
      while (k <= lastChange) {
        if (rows[k].kind !== "context") {
          pushRow(rows[k])
          k++
          continue
        }
        let t = k
        while (t <= lastChange && rows[t].kind === "context") t++
        const run = rows.slice(k, t)
        const keep = INLINE_DIFF_CONTEXT_KEEP * 2
        if (run.length > keep) {
          for (const r of run.slice(0, INLINE_DIFF_CONTEXT_KEEP)) pushRow(r)
          pushGap(run.length - keep)
          for (const r of run.slice(-INLINE_DIFF_CONTEXT_KEEP)) pushRow(r)
        } else {
          for (const r of run) pushRow(r)
        }
        k = t
      }
      const tail = rows.slice(lastChange + 1)
      if (tail.length > INLINE_DIFF_CONTEXT_KEEP) {
        for (const r of tail.slice(0, INLINE_DIFF_CONTEXT_KEEP)) pushRow(r)
        pushGap(tail.length - INLINE_DIFF_CONTEXT_KEEP)
      } else {
        for (const r of tail) pushRow(r)
      }
    }
    return out
  }
  function normDiffPath(p) {
    let s = typeof p === "string" ? p.trim().replace(/\\/g, "/") : ""
    while (s.startsWith("./")) s = s.slice(2)
    return s.toLowerCase()
  }
  function sameDiffFileJs(a, b) {
    const x = normDiffPath(a)
    const y = normDiffPath(b)
    if (!x || !y) return false
    return x === y || x.endsWith("/" + y) || y.endsWith("/" + x)
  }
  function changeForDiffFile(file) {
    const items = Array.isArray(S.changes) ? S.changes : []
    for (const it of items) {
      if (it && typeof it.file === "string" && sameDiffFileJs(it.file, file)) return it
    }
    return undefined
  }
  function diffRowEl(row) {
    if (row.kind === "gap") {
      return h("div", "inline-diff-row gap", "… " + row.gapCount + (row.gapCount === 1 ? " linha" : " linhas") + " …")
    }
    const el = h("div", "inline-diff-row " + row.kind)
    el.append(h("span", "inline-diff-no", row.oldNo !== undefined ? String(row.oldNo) : ""))
    el.append(h("span", "inline-diff-no", row.newNo !== undefined ? String(row.newNo) : ""))
    el.append(h("span", "inline-diff-sign", row.kind === "add" ? "+" : row.kind === "delete" ? "−" : ""))
    el.append(h("span", "inline-diff-text", row.text))
    return el
  }
  // O diff de uma part (T37), ou `undefined` quando não há patch para
  // mostrar (sem `diff`, patch vazio ou tool em erro).
  function diffOfPart(p) {
    if (!p || p.status === "error") return undefined
    const d = p.diff
    return d && typeof d.patch === "string" && d.patch && typeof d.file === "string" && d.file ? d : undefined
  }
  // Ver diff/Manter/Desfazer do working set (a extensão decide tudo — ver
  // `viewFileDiff`/`keepFileChange`/`undoFileChange`), para a própria
  // linha da tool: o caminho clicável, as contagens e o `novo` já lá
  // estão, por isso o bloco por baixo não repete cabeçalho nenhum.
  // Depois de Manter/Desfazer bem-sucedidos fica só o rótulo
  // `mantido`/`desfeito` neste sítio.
  function buildDiffActions(entry, d) {
    const p = entry.part
    const actions = h("span", "inline-diff-actions")
    const resolved = S.diffResolved.get(p.id)
    if (resolved) {
      actions.append(h("span", "inline-diff-resolved-label", resolved === "undone" ? "desfeito" : "mantido"))
      return actions
    }
    const pending = S.diffPending.has(p.id)
    const change = changeForDiffFile(d.file)
    const known = !!change
    const undoConflicts = !!change && change.undoDisabled === true
    const notKnownTitle = "A alteração ainda não entrou na lista do working set"
    const viewBtn = h("button", "btn secondary inline-diff-action", "Ver diff")
    viewBtn.type = "button"
    viewBtn.title = known ? "Ver o antes e o depois deste ficheiro" : notKnownTitle
    viewBtn.disabled = pending || !known
    viewBtn.addEventListener("click", () => post({ type: "viewFileDiff", file: d.file }))
    const keepBtn = h("button", "btn secondary inline-diff-action", "Manter")
    keepBtn.type = "button"
    keepBtn.title = known ? "Tirar da lista, sem desfazer a alteração" : notKnownTitle
    keepBtn.disabled = pending || !known
    keepBtn.addEventListener("click", () => {
      S.diffPending.set(p.id, "kept")
      post({ type: "keepFileChange", file: d.file })
      renderPart(entry)
    })
    const undoBtn = h("button", "btn danger inline-diff-action", "Desfazer")
    undoBtn.type = "button"
    undoBtn.title = !known
      ? notKnownTitle
      : undoConflicts
        ? "o ficheiro mudou depois do agente"
        : "Repor o conteúdo anterior deste ficheiro (pede confirmação)"
    undoBtn.disabled = pending || !known || S.busy || undoConflicts
    undoBtn.addEventListener("click", () => {
      S.diffPending.set(p.id, "undone")
      post({ type: "undoFileChange", file: d.file })
      renderPart(entry)
    })
    actions.append(viewBtn, keepBtn, undoBtn)
    return actions
  }
  // Corpo do diff por baixo da linha da tool (T37), sem cabeçalho: as
  // linhas do patch, contexto longo recolhido e no máximo ~30 linhas
  // visíveis. Depois de Manter/Desfazer bem-sucedidos não há corpo —
  // fica só a linha da tool, com o rótulo `mantido`/`desfeito`.
  function buildDiffBlock(entry) {
    const p = entry.part
    const d = diffOfPart(p)
    if (!d || S.diffResolved.has(p.id)) return null
    const box = h("div", "inline-diff")
    const rows = diffDisplayRowsJs(d.patch)
    const showAll = S.diffShowAll.has(p.id)
    const visible = showAll ? rows : rows.slice(0, INLINE_DIFF_MAX_VISIBLE_ROWS)
    const body = h("div", "inline-diff-body")
    for (const row of visible) body.append(diffRowEl(row))
    box.append(body)
    if (rows.length > INLINE_DIFF_MAX_VISIBLE_ROWS) {
      const hidden = rows.length - INLINE_DIFF_MAX_VISIBLE_ROWS
      const more = h(
        "button",
        "btn secondary inline-diff-more",
        showAll ? "Mostrar menos" : "Mostrar tudo (" + hidden + (hidden === 1 ? " linha)" : " linhas)"),
      )
      more.type = "button"
      more.addEventListener("click", () => {
        if (S.diffShowAll.has(p.id)) S.diffShowAll.delete(p.id)
        else S.diffShowAll.add(p.id)
        renderPart(entry)
      })
      box.append(more)
    }
    return box
  }

  // ---------- tools compactas: linhas únicas (T36) ----------
  function toolDot(status) {
    const d = h("span", "tool-dot " + validToolStatus(status))
    d.setAttribute("aria-hidden", "true")
    return d
  }
  function toggleToolExpanded(entry) {
    if (S.toolExpanded.has(entry.part.id)) S.toolExpanded.delete(entry.part.id)
    else S.toolExpanded.add(entry.part.id)
    renderPart(entry)
    relayoutReadingGroups(entry.part.messageID)
  }
  function toolLineTitleText(part, line) {
    const lines = [line.label]
    if (
      part &&
      part.subagent &&
      typeof part.subagent.sessionID === "string" &&
      part.subagent.sessionID
    ) {
      // O id da sessão filha vive só no tooltip (T36).
      lines.push(part.subagent.sessionID)
    }
    return lines.filter((l) => l && l !== "").join("\n")
  }
  function buildToolLineButton(entry, line, status, titleText) {
    const expanded = S.toolExpanded.has(entry.part.id)
    const btn = h("button", "tool-line")
    btn.type = "button"
    btn.setAttribute("aria-expanded", String(expanded))
    btn.setAttribute(
      "aria-label",
      line.label + ". " + statusPt(status) + ". " + (expanded ? "Esconder detalhes" : "Mostrar detalhes"),
    )
    if (titleText) btn.title = titleText
    btn.append(toolDot(status))
    btn.append(h("span", "tool-verb", line.verb))
    if (line.isTask && line.taskPieces) {
      line.taskPieces.forEach((piece, idx) => {
        if (idx > 0) btn.append(document.createTextNode(" · "))
        const cls = piece.duration ? "tool-meta tool-duration" : idx === 0 ? "tool-arg" : "tool-meta"
        btn.append(h("span", cls, piece.text))
      })
    } else {
      if (line.argument) btn.append(h("span", "tool-arg" + (line.mono ? " mono" : ""), line.argument))
      if (line.extra) btn.append(h("span", "tool-extra", line.extra))
    }
    btn.addEventListener("click", () => toggleToolExpanded(entry))
    // T63: "Parar" do subagente a correr, ao lado da linha (nunca dentro do
    // botão que expande). Só com sessão filha conhecida na part; a extensão
    // revalida o id antes de abortar. Probe T63: abortar a filha não aborta
    // o pai — a part fica em erro e a volta principal continua.
    const stopBtn = taskStopButton(entry, status)
    if (stopBtn) {
      const wrap = h("div", "tool-line-row task-stop-row")
      wrap.append(btn, stopBtn)
      return wrap
    }
    return btn
  }
  // Botão "Parar" de uma tool `task` a correr (T63): texto plano, sem aviso
  // de paragem total — a sonda no servidor real confirmou que abortar a
  // sessão filha não pára a volta do pai.
  function taskStopButton(entry, status) {
    const p = entry.part
    if (!p || !isTaskToolName(p.tool)) return null
    if (status !== "running") return null
    const sessionID = p.subagent && typeof p.subagent.sessionID === "string" ? p.subagent.sessionID.trim() : ""
    if (!sessionID) return null
    const title =
      (p.subagent && typeof p.subagent.title === "string" && p.subagent.title) ||
      (typeof p.title === "string" && p.title) ||
      "Subagente"
    const btn = h("button", "tool-stop", "Parar")
    btn.type = "button"
    btn.title = "Parar o subagente: " + title
    btn.setAttribute("aria-label", "Parar o subagente: " + title)
    btn.addEventListener("click", (ev) => {
      if (ev && ev.stopPropagation) ev.stopPropagation()
      btn.disabled = true
      post({ type: "stopTask", sessionID })
    })
    return btn
  }
  // Linha da tool com diff (T37), sem cabeçalho duplicado no bloco por
  // baixo: o ponto e o verbo ficam no botão que expande/recolhe (o
  // caminho é um botão à parte — abrir, não expandir), seguidos do
  // caminho clicável, das contagens `+N −M` da linha compacta, do
  // `novo` e dos botões do working set à direita; sem espaço, os
  // botões passam para a linha de baixo desta mesma linha da tool.
  function buildToolLineRow(entry, line, status, titleText, d) {
    const expanded = S.toolExpanded.has(entry.part.id)
    const toggle = h("button", "tool-line tool-line-toggle")
    toggle.type = "button"
    toggle.setAttribute("aria-expanded", String(expanded))
    toggle.setAttribute(
      "aria-label",
      line.label + ". " + statusPt(status) + ". " + (expanded ? "Esconder detalhes" : "Mostrar detalhes"),
    )
    if (titleText) toggle.title = titleText
    toggle.append(toolDot(status), h("span", "tool-verb", line.verb))
    toggle.addEventListener("click", () => toggleToolExpanded(entry))
    const row = h("div", "tool-line-row")
    row.append(toggle, fileLink(d.file))
    if (line.extra) row.append(h("span", "tool-extra", line.extra))
    if (d.isNew === true) row.append(h("span", "inline-diff-new", "novo"))
    row.append(buildDiffActions(entry, d))
    return row
  }
  function toolExpandedContent(entry, line) {
    const p = entry.part
    const box = h("div", "tool-expanded")
    let has = false
    if (line.isTask) {
      if (p.subagent) {
        has = true
        const tools = Array.isArray(p.subagent.tools) ? p.subagent.tools.filter((t) => t && typeof t.tool === "string") : []
        if (tools.length) {
          for (const t of tools) {
            const childLine = toolLineData({ tool: t.tool, status: t.status, title: t.title })
            const row = h("div", "tool-child-line")
            row.title = childLine.label
            row.append(h("span", "tool-child-prefix", "⎿"), toolDot(validToolStatus(t.status)), h("span", "tool-arg", childLine.label))
            // Erro da tool filha: primeira linha na própria linha, texto
            // completo (já truncado pela extensão) no tooltip.
            const childError = t.status === "error" && typeof t.error === "string" ? t.error : undefined
            const summary = toolResultSummary({ status: t.status, output: childError })
            if (summary) row.append(h("span", "tool-child-summary", summary))
            if (childError) row.title = childLine.label + "\n" + childError
            box.append(row)
          }
        } else {
          box.append(h("div", "tool-child-empty", "Sem tools registadas ainda."))
        }
      } else if (p.status === "running" || p.status === "pending" || composerTaskStatus(p) === "running") {
        has = true
        box.append(h("div", "tool-child-empty", "Subagente a iniciar…"))
      }
    } else {
      const candidate = fileRefFromTextJs(line.argument) || fileRefFromTextJs(p.title)
      if (candidate) {
        has = true
        box.append(fileLink(candidate))
      }
    }
    if (p.input) {
      has = true
      box.append(h("div", "label", "Entrada"), h("pre", null, p.input))
    }
    if (p.output) {
      has = true
      box.append(h("div", "label", p.status === "error" ? "Erro" : "Saída"), h("pre", p.status === "error" ? "err" : null, p.output))
    }
    if (!has) box.append(h("div", "tool-child-empty", "Sem detalhes."))
    return box
  }
  function renderToolPart(entry) {
    const p = entry.part
    const el = entry.el
    el.textContent = ""
    const status = isTaskToolName(p.tool) ? composerTaskStatus(p) : validToolStatus(p.status)
    const line = toolLineData(p, toolDurationMs(p.id))
    const titleText = toolLineTitleText(p, line)
    // Diff inline (T37): caminho, contagens, `novo` e botões vivem na
    // própria linha da tool; o bloco logo por baixo é só o corpo.
    const d = diffOfPart(p)
    if (d) el.append(buildToolLineRow(entry, line, status, titleText, d))
    else el.append(buildToolLineButton(entry, line, status, titleText))
    if (d) {
      const diffBlock = buildDiffBlock(entry)
      if (diffBlock) el.append(diffBlock)
    }
    const summary = toolResultSummary(p)
    if (summary) el.append(h("div", "tool-summary", summary))
    if (S.toolExpanded.has(p.id)) el.append(toolExpandedContent(entry, line))
  }
  function renderReadingGroup(entry, runEntries) {
    const el = entry.el
    el.textContent = ""
    const parts = runEntries.map((e) => e.part)
    const label = readingGroupLabelJs(parts) || "Leituras"
    const status = readingGroupStatusJs(parts)
    const expanded = S.toolExpanded.has(entry.part.id)
    const btn = h("button", "tool-line")
    btn.type = "button"
    btn.setAttribute("aria-expanded", String(expanded))
    btn.setAttribute(
      "aria-label",
      label + ". " + statusPt(status) + ". " + (expanded ? "Esconder detalhes" : "Mostrar detalhes"),
    )
    const titleText = parts.map((part) => toolLineData(part).label).filter((l) => l && l !== "").join("\n")
    if (titleText) btn.title = titleText
    btn.append(toolDot(status), h("span", "tool-arg tool-group-label", label))
    btn.addEventListener("click", () => toggleToolExpanded(entry))
    el.append(btn)
    if (expanded) {
      const box = h("div", "tool-expanded tool-group-expanded")
      for (const part of parts) {
        const child = toolLineData(part)
        const row = h("div", "tool-child-line")
        row.title = child.label
        row.append(h("span", "tool-child-prefix", "⎿"), toolDot(validToolStatus(part.status)), h("span", "tool-arg", child.label))
        const summary = toolResultSummary(part)
        if (summary) row.append(h("span", "tool-child-summary", summary))
        box.append(row)
      }
      el.append(box)
    }
  }
  // Reagrupa as leituras seguidas de uma mensagem: a primeira linha da
  // corrida vira a linha-resumo do grupo e as restantes escondem-se (o
  // expandido do grupo mostra as linhas individuais).
  function relayoutReadingGroups(messageID) {
    if (typeof messageID !== "string" || !messageID) return
    const entries = []
    for (const e of S.parts.values()) {
      if (e && e.part && e.part.messageID === messageID) entries.push(e)
    }
    let run = []
    const flushRun = () => {
      if (run.length >= 2) {
        renderReadingGroup(run[0], run)
        for (let i = 1; i < run.length; i++) {
          run[i].el.classList.add("hidden")
          run[i].el.classList.add("tool-group-member")
          run[i].el.textContent = ""
        }
      } else if (run.length === 1) {
        const single = run[0]
        if (single.el.classList.contains("tool-group-member")) {
          single.el.classList.remove("hidden")
          single.el.classList.remove("tool-group-member")
          renderToolPart(single)
        }
      }
      run = []
    }
    for (const entry of entries) {
      const part = entry.part
      if (part.type === "tool" && isReadingToolName(part.tool)) run.push(entry)
      else flushRun()
    }
    flushRun()
  }
  // Linha única de custo no fim de cada turno (T36): a part `step-finish`
  // em si não se desenha; actualiza o total da mensagem, movido para o fim
  // do bloco, com o detalhe por passo no `title`.
  function renderTurnTotal(part) {
    const steps = []
    for (const e of S.parts.values()) {
      if (e && e.part && e.part.type === "step-finish" && e.part.messageID === part.messageID) steps.push(e.part)
    }
    let el = S.turnTotals.get(part.messageID)
    if (!el) {
      el = h("div", "turn-total")
      S.turnTotals.set(part.messageID, el)
    }
    // Variante do turno (T41): a dos `step-finish` carimbada pela extensão
    // (ao vivo ou do histórico); a última conhecida fica.
    let turnVariant
    for (const step of steps) {
      if (typeof step.variant === "string" && step.variant.trim()) turnVariant = step.variant
    }
    const label = formatTurnTotalJs(sumStepFinishesJs(steps), turnVariant)
    el.textContent = label
    el.title = turnDetailTitleJs(steps)
    el.classList.toggle("hidden", !label)
    const block = blockFor(part.messageID)
    const bar = S.turnActions.get(part.messageID)?.bar
    if (bar && bar.parentNode === block) block.insertBefore(el, bar)
    else block.append(el)
    ensureTurnActions(part.messageID)
  }

  function renderPart(entry) {
    const p = entry.part
    const el = entry.el
    switch (p.type) {
      case "text":
        renderMarkdown(el, p.text || "")
        break
      case "reasoning": {
        let body = el.querySelector(".reason-body")
        if (!body) {
          el.textContent = ""
          const d = h("details", "reasoning")
          d.append(h("summary", null, "A pensar…"))
          body = h("div", "reason-body")
          d.append(body)
          el.append(d)
        }
        body.textContent = p.text || ""
        break
      }
      case "tool":
        // Linha única compacta (T36): o agrupamento de leituras seguidas é
        // aplicado a seguir ao render, em `relayoutReadingGroups` (flush).
        renderToolPart(entry)
        break
      case "patch": {
        el.textContent = ""
        el.append(h("div", "label", "Ficheiros alterados:"))
        const ul = h("ul", "files")
        for (const f of p.files || []) {
          const li = h("li")
          li.append(fileLink(f))
          ul.append(li)
        }
        el.append(ul)
        break
      }
      case "step-finish":
        // Sem linha por passo (T36): a part fica vazia e o total do turno
        // aparece uma só vez no fim do bloco do assistente.
        el.textContent = ""
        el.classList.add("hidden")
        renderTurnTotal(p)
        break
    }
  }
  function statusPt(s) {
    return { pending: "pendente", running: "a correr", completed: "concluído", error: "erro" }[s] || s
  }

  // ---------- subagentes (T16) ----------
  // A ligação tool `task` -> sessão filha vive na extensão
  // (src/core/subagents.ts); aqui só se pinta o snapshot que vem na part:
  // título/estado no resumo colapsável e as tools usadas no corpo.
  // Rótulos duplicados de subagentStatusLabel (JS puro sem imports).
  function isTaskToolName(tool) {
    return typeof tool === "string" && tool.trim().toLowerCase() === "task"
  }
  function subagentStatusPt(s) {
    return { pending: "pendente", running: "a correr", completed: "concluída", error: "erro" }[s] || s
  }
  // O bloco grande do subagente (T16) saiu com as linhas compactas (T36):
  // a tool `task` é uma linha só e as tools da filha aparecem no expandido
  // dessa linha (ver `toolExpandedContent`).

  function partClass(t) {
    return "part " + t.replace("-", "_")
  }

  function upsertPart(part, createdAt) {
    if (createdAt !== undefined) noteTurnCreatedAt(part.messageID, createdAt)
    let e = S.parts.get(part.id)
    if (!e) {
      e = { part, el: h("div", partClass(part.type)) }
      S.parts.set(part.id, e)
      withScroll(() => {
        const block = blockFor(part.messageID)
        const bar = S.turnActions.get(part.messageID)?.bar
        if (bar && bar.parentNode === block) block.insertBefore(e.el, bar)
        else block.append(e.el)
        ensureTurnActions(part.messageID)
      })
    } else {
      e.part = part
    }
    // Duração das linhas `task` (T36): só conta a partir da primeira vez em
    // que a tool aparece pendente/a correr nesta vista — uma task já
    // concluída no histórico não ganha uma duração inventada.
    if (part.type === "tool") {
      if (!S.toolFirstSeen.has(part.id) && (part.status === "pending" || part.status === "running")) {
        S.toolFirstSeen.set(part.id, Date.now())
      }
      if ((part.status === "completed" || part.status === "error") && !S.toolFinishedAt.has(part.id)) {
        S.toolFinishedAt.set(part.id, Date.now())
      }
    }
    markDirty(part.id)
  }

  function deltaPart(m) {
    let e = S.parts.get(m.partID)
    if (!e) {
      upsertPart({ id: m.partID, messageID: m.messageID, type: m.partType, text: "" })
      e = S.parts.get(m.partID)
    }
    e.part.text = (e.part.text || "") + m.delta
    markDirty(m.partID)
  }

  function markDirty(id) {
    S.dirty.add(id)
    if (!S.raf) S.raf = requestAnimationFrame(flush)
  }
  function flush() {
    S.raf = 0
    const ids = Array.from(S.dirty)
    S.dirty.clear()
    withScroll(() => {
      const toolMessages = new Set()
      for (const id of ids) {
        const e = S.parts.get(id)
        if (e) {
          if (e.part && e.part.type === "tool") toolMessages.add(e.part.messageID)
          renderPart(e)
        }
      }
      // Leituras seguidas da mesma mensagem agrupam-se numa linha só (T36).
      for (const messageID of toolMessages) relayoutReadingGroups(messageID)
    })
    // Procura (T49): um re-render apaga os destaques do trecho remontado;
    // se a barra continua aberta, repõe-os sobre o texto novo.
    if (S.find.open && S.find.query) runFind()
    // As tools task mudaram de estado: a pílula de subagentes segue (T35).
    renderComposerBar()
  }

  // ---------- permissões ----------
  function addPermission(r) {
    if (S.permissions.has(r.id)) return
    withScroll(() => {
      const card = h("div", "permission")
      card.setAttribute("role", "alertdialog")
      if (r.subagent) card.append(h("div", "perm-subagent", "Subagente: " + r.subagent))
      card.append(h("div", "perm-title", r.title))
      card.append(h("div", "perm-type", "Tipo: " + r.type))
      if (r.detail) card.append(h("pre", null, r.detail))
      const row = h("div", "perm-actions")
      const choices = [
        ["once", "Permitir uma vez", "primary"],
        ["always", "Sempre nesta sessão", "secondary"],
        ["project", "Sempre neste projeto", "secondary"],
        ["reject", "Rejeitar", "danger"],
      ]
      for (const [resp, label, cls] of choices) {
        const b = h("button", "btn " + cls, label)
        b.type = "button"
        b.addEventListener("click", () => {
          for (const x of row.querySelectorAll("button")) x.disabled = true
          if (resp === "project") {
            post({ type: "permissionAlwaysProject", permissionID: r.id, sessionID: r.sessionID })
          } else {
            post({ type: "permissionReply", permissionID: r.id, sessionID: r.sessionID, response: resp })
          }
        })
        row.append(b)
      }
      card.append(row)
      S.permissions.set(r.id, card)
      list.append(card)
    })
  }

  // ---------- perguntas do agente (tool `question`) ----------
  // Como o AskUserQuestion do Claude Code e as perguntas do Copilot: cartão
  // no chat com opções clicáveis (1–9), "Outra resposta" escrita, escolha
  // múltipla, um separador por pergunta, Enviar e Ignorar (Esc). O agente
  // está parado até à resposta; o cartão fica no histórico como resumo.

  function questionAnswers(q) {
    return q.request.questions.map((item, i) => {
      const pick = q.picks[i]
      const labels = item.options.map((o) => o.label).filter((l) => pick.selected.has(l))
      const custom = pick.custom.trim()
      if (custom && !labels.includes(custom)) labels.push(custom)
      return labels
    })
  }

  function questionComplete(q) {
    return questionAnswers(q).every((a) => a.length > 0)
  }

  function submitQuestion(q) {
    if (q.sent || !questionComplete(q)) return
    q.sent = true
    q.card.classList.add("q-sending")
    renderQuestion(q)
    post({ type: "questionReply", questionID: q.request.id, answers: questionAnswers(q) })
  }

  function dismissQuestion(q) {
    if (q.sent) return
    q.sent = true
    q.card.classList.add("q-sending")
    renderQuestion(q)
    post({ type: "questionReject", questionID: q.request.id })
  }

  // Próxima pergunta sem resposta depois da actual (ou -1).
  function nextUnanswered(q) {
    const answers = questionAnswers(q)
    for (let k = 1; k <= answers.length; k++) {
      const i = (q.tab + k) % answers.length
      if (answers[i].length === 0) return i
    }
    return -1
  }

  // Escolha de uma opção: única = substitui e avança (ou envia, se for a
  // última em falta); múltipla = alterna.
  function chooseOption(q, index, optionIndex) {
    if (q.sent) return
    const item = q.request.questions[index]
    const option = item.options[optionIndex]
    if (!option) return
    const pick = q.picks[index]
    if (item.multiple) {
      if (pick.selected.has(option.label)) pick.selected.delete(option.label)
      else pick.selected.add(option.label)
      renderQuestion(q, optionIndex)
      return
    }
    pick.selected = new Set([option.label])
    pick.custom = ""
    const next = nextUnanswered(q)
    if (next === -1) {
      submitQuestion(q)
      return
    }
    q.tab = next
    renderQuestion(q, 0)
  }

  function renderQuestion(q, focusOption) {
    const { card, request } = q
    card.textContent = ""
    const top = h("div", "q-top")
    top.append(h("span", "q-badge", "❓ Pergunta do agente"))
    if (request.subagent) top.append(h("span", "q-subagent", "Subagente: " + request.subagent))
    card.append(top)

    const many = request.questions.length > 1
    if (many) {
      const tabs = h("div", "q-tabs")
      tabs.setAttribute("role", "tablist")
      const answers = questionAnswers(q)
      request.questions.forEach((item, i) => {
        const t = h("button", "q-tab" + (i === q.tab ? " active" : ""), (answers[i].length ? "✓ " : "○ ") + item.header)
        t.type = "button"
        t.setAttribute("role", "tab")
        t.setAttribute("aria-selected", String(i === q.tab))
        t.disabled = q.sent
        t.addEventListener("click", () => {
          q.tab = i
          renderQuestion(q, 0)
        })
        tabs.append(t)
      })
      card.append(tabs)
    }

    const index = q.tab
    const item = request.questions[index]
    const pick = q.picks[index]
    if (!many) card.append(h("div", "q-header", item.header))
    card.append(h("div", "q-text", item.question))
    if (item.multiple) card.append(h("div", "q-hint", "Escolhe uma ou mais opções."))

    const options = h("div", "q-options")
    options.setAttribute("role", item.multiple ? "group" : "radiogroup")
    const buttons = []
    item.options.forEach((option, i) => {
      const chosen = pick.selected.has(option.label)
      const b = h("button", "q-option" + (chosen ? " chosen" : ""))
      b.type = "button"
      b.disabled = q.sent
      b.setAttribute("role", item.multiple ? "checkbox" : "radio")
      b.setAttribute("aria-checked", String(chosen))
      const mark = item.multiple ? (chosen ? "☑" : "☐") : String(i + 1)
      b.append(h("span", "q-num", mark))
      const body = h("span", "q-body")
      body.append(h("span", "q-label", option.label))
      if (option.description) body.append(h("span", "q-desc", option.description))
      b.append(body)
      b.addEventListener("click", () => chooseOption(q, index, i))
      options.append(b)
      buttons.push(b)
    })
    card.append(options)

    let other = null
    if (item.custom) {
      const row = h("label", "q-other" + (pick.custom.trim() ? " chosen" : ""))
      row.append(h("span", "q-num", String(item.options.length + 1)))
      other = h("input", "q-other-input")
      other.type = "text"
      other.placeholder = item.options.length ? "Outra resposta…" : "Escreve a resposta…"
      other.value = pick.custom
      other.disabled = q.sent
      other.setAttribute("aria-label", "Outra resposta para: " + item.header)
      other.addEventListener("input", () => {
        pick.custom = other.value
        // Escolha única: a resposta escrita substitui a opção marcada.
        if (!item.multiple && other.value.trim()) pick.selected.clear()
        row.classList.toggle("chosen", other.value.trim() !== "")
        for (const [i, b] of buttons.entries()) {
          const chosen = pick.selected.has(item.options[i].label)
          b.classList.toggle("chosen", chosen)
          b.setAttribute("aria-checked", String(chosen))
        }
        updateQuestionActions(q)
      })
      other.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault()
          ev.stopPropagation()
          if (!other.value.trim()) return
          const next = nextUnanswered(q)
          if (next === -1) submitQuestion(q)
          else {
            q.tab = next
            renderQuestion(q, 0)
          }
        } else if (ev.key === "Escape") {
          ev.preventDefault()
          ev.stopPropagation()
          dismissQuestion(q)
        }
      })
      row.append(other)
      card.append(row)
    }

    const actions = h("div", "q-actions")
    const sendBtn = h("button", "btn primary q-send", many ? "Enviar respostas" : "Enviar")
    sendBtn.type = "button"
    sendBtn.addEventListener("click", () => submitQuestion(q))
    const skipBtn = h("button", "btn secondary q-skip", "Ignorar")
    skipBtn.type = "button"
    skipBtn.title = "Recusa a pergunta: o agente pára esta volta (Esc)"
    skipBtn.addEventListener("click", () => dismissQuestion(q))
    actions.append(sendBtn, skipBtn)
    actions.append(
      h("span", "q-keys", q.sent ? "A enviar…" : "1–9 escolhe · ↑↓ navega · Enter envia · Esc ignora"),
    )
    card.append(actions)
    q.sendBtn = sendBtn
    q.skipBtn = skipBtn
    updateQuestionActions(q)

    if (focusOption !== undefined && !q.sent) {
      const target = buttons[Math.min(focusOption, buttons.length - 1)] || other
      if (target) target.focus()
    }
  }

  function updateQuestionActions(q) {
    if (!q.sendBtn) return
    q.sendBtn.disabled = q.sent || !questionComplete(q)
    q.skipBtn.disabled = q.sent
  }

  function onQuestionKey(q, ev) {
    if (q.sent || ev.target instanceof HTMLInputElement) return
    const item = q.request.questions[q.tab]
    if (ev.key === "Escape") {
      ev.preventDefault()
      dismissQuestion(q)
      return
    }
    if (/^[1-9]$/.test(ev.key)) {
      const n = Number(ev.key) - 1
      ev.preventDefault()
      if (n < item.options.length) chooseOption(q, q.tab, n)
      else if (n === item.options.length && item.custom) q.card.querySelector(".q-other-input")?.focus()
      return
    }
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      const focusables = [...q.card.querySelectorAll(".q-option, .q-other-input")]
      const at = focusables.indexOf(document.activeElement)
      const step = ev.key === "ArrowDown" ? 1 : -1
      const next = focusables[(at + step + focusables.length) % focusables.length]
      if (next) {
        ev.preventDefault()
        next.focus()
      }
      return
    }
    if ((ev.key === "ArrowRight" || ev.key === "ArrowLeft") && q.request.questions.length > 1) {
      ev.preventDefault()
      const n = q.request.questions.length
      q.tab = (q.tab + (ev.key === "ArrowRight" ? 1 : n - 1)) % n
      renderQuestion(q, 0)
      return
    }
    // Enter numa opção já é o clique do botão; fora dela envia se estiver completa.
    if (ev.key === "Enter" && !(ev.target instanceof HTMLButtonElement)) {
      ev.preventDefault()
      submitQuestion(q)
    }
  }

  function addQuestion(r) {
    if (!r || !Array.isArray(r.questions) || r.questions.length === 0 || S.questions.has(r.id)) return
    const card = h("div", "question")
    card.setAttribute("role", "dialog")
    card.setAttribute("aria-label", "Pergunta do agente")
    card.tabIndex = -1
    const q = {
      card,
      request: r,
      picks: r.questions.map(() => ({ selected: new Set(), custom: "" })),
      tab: 0,
      sent: false,
    }
    card.addEventListener("keydown", (ev) => onQuestionKey(q, ev))
    S.questions.set(r.id, q)
    // Foco no cartão (como o Claude Code), salvo se o utilizador está a
    // escrever no compositor.
    const typing = document.activeElement === input && input.value.trim() !== ""
    withScroll(() => {
      list.append(card)
      renderQuestion(q, typing ? undefined : 0)
    })
  }

  // Pergunta fechada: o cartão passa a resumo no histórico.
  function resolveQuestion(questionID, answers) {
    const q = S.questions.get(questionID)
    if (!q) return
    S.questions.delete(questionID)
    const { card, request } = q
    card.textContent = ""
    card.className = "question resolved"
    card.removeAttribute("role")
    card.tabIndex = -1
    if (!Array.isArray(answers)) {
      card.append(h("div", "q-resolved-title", "Pergunta ignorada"))
      card.append(h("div", "q-resolved-line", request.questions.map((i) => i.question).join(" · ")))
      return
    }
    card.append(h("div", "q-resolved-title", "✓ Respondeste"))
    request.questions.forEach((item, i) => {
      const given = Array.isArray(answers[i]) ? answers[i] : []
      const line = h("div", "q-resolved-line")
      line.append(h("span", "q-resolved-header", item.header + ": "))
      line.append(h("span", null, given.length ? given.join(", ") : "(sem resposta)"))
      card.append(line)
    })
  }

  // Compositor com uma pergunta aberta de uma só pergunta que aceita texto:
  // o que se escreve é a resposta (a "Outra resposta" do Claude Code).
  function answerOpenQuestionWith(text) {
    for (const q of S.questions.values()) {
      if (q.sent || q.request.questions.length !== 1 || !q.request.questions[0].custom) continue
      q.picks[0] = { selected: new Set(), custom: text }
      submitQuestion(q)
      return true
    }
    return false
  }

  function notice(cls, text) {
    withScroll(() => list.append(h("div", cls, text)))
  }

  // Linha compacta genérica (T62): aviso da extensão no chat, por textContent.
  function renderNoticeRow(level, text) {
    if (typeof text !== "string" || text === "") return
    const cls = level === "warning" ? "notice-row notice-warning" : "notice-row notice-info"
    notice(cls, text)
  }

  // ---------- ferramentas do modelo (/tools, T39) ----------
  // A lista vem já convertida e anotada da extensão (src/core/toolsList.ts);
  // aqui só se pinta o bloco colapsável, tudo por textContent. O cabeçalho
  // (`Tools · <modelo> · N`) e o rótulo de cada efeito duplicam o núcleo.
  function toolEffectLabel(effect) {
    return (
      { free: "livre", auto: "automática", ask: "pergunta", deny: "negada", pattern: "depende do comando" }[effect] ||
      "pergunta"
    )
  }
  function renderToolsList(toolsListData) {
    if (!toolsListData || typeof toolsListData !== "object") return
    // Defensivo: a pseudo-tool interna `invalid` nunca se mostra nem conta.
    const tools = (Array.isArray(toolsListData.tools) ? toolsListData.tools : []).filter(
      (t) => t && typeof t.name === "string" && t.name && t.name.trim().toLowerCase() !== "invalid",
    )
    const modelID = typeof toolsListData.modelID === "string" ? toolsListData.modelID : ""
    const headerText = "Tools · " + (modelID ? modelID + " · " : "") + tools.length
    withScroll(() => {
      const box = h("div", "tools-list-block")
      const body = h("div", "tools-body")
      const head = h("button", "tool-line tools-head")
      head.type = "button"
      const headLabel = (open) => headerText + ". " + (open ? "Esconder ferramentas" : "Mostrar ferramentas")
      head.setAttribute("aria-expanded", "true")
      head.setAttribute("aria-label", headLabel(true))
      const dot = h("span", "tools-dot")
      dot.setAttribute("aria-hidden", "true")
      head.append(dot, h("span", "tool-verb", headerText))
      head.addEventListener("click", () => {
        const hidden = body.classList.toggle("hidden")
        head.setAttribute("aria-expanded", String(!hidden))
        head.setAttribute("aria-label", headLabel(!hidden))
      })
      box.append(head)
      if (typeof toolsListData.summary === "string" && toolsListData.summary) {
        body.append(h("div", "tools-summary", toolsListData.summary))
      }
      let shown = 0
      for (const t of tools) {
        if (!t || typeof t.name !== "string" || !t.name) continue
        shown++
        const summary = typeof t.summary === "string" ? t.summary : ""
        const effect = ["free", "auto", "ask", "deny", "pattern"].includes(t.permission) ? t.permission : "ask"
        const effectLabel = toolEffectLabel(effect)
        const item = h("div", "tools-item")
        const row = h("button", "tool-line tools-row")
        row.type = "button"
        const rowLabel = (open) =>
          t.name + (summary ? ". " + summary : "") + ". " + effectLabel + ". " + (open ? "Esconder detalhes" : "Mostrar detalhes")
        row.setAttribute("aria-expanded", "false")
        row.setAttribute("aria-label", rowLabel(false))
        row.title = t.name
        row.append(h("span", "tool-verb tools-name", t.name))
        if (summary) row.append(h("span", "tool-arg", summary))
        row.append(h("span", "tool-extra tools-effect effect-" + effect, effectLabel))
        const detail = h("div", "tool-expanded tools-detail hidden")
        detail.append(h("div", "label", "Descrição"))
        const description =
          typeof t.description === "string" && t.description ? t.description : summary || "Sem descrição."
        detail.append(h("pre", "tools-description", description))
        detail.append(h("div", "label", "Parâmetros"))
        const params = Array.isArray(t.parameters) ? t.parameters.filter((p) => typeof p === "string" && p) : []
        detail.append(h("div", "tools-params", params.length ? params.join(", ") : "Sem parâmetros."))
        row.addEventListener("click", () => {
          const hidden = detail.classList.toggle("hidden")
          row.setAttribute("aria-expanded", String(!hidden))
          row.setAttribute("aria-label", rowLabel(!hidden))
        })
        item.append(row, detail)
        body.append(item)
      }
      if (shown === 0) body.append(h("div", "tool-child-empty", "Nenhuma ferramenta para este modelo."))
      box.append(body)
      list.append(box)
    })
  }

  // ---------- skills carregadas (/skills) ----------
  // A lista vem já convertida da extensão (src/core/skills.ts); o mesmo
  // bloco colapsável do /tools, tudo por textContent.
  function skillOriginLabel(origin) {
    return { project: "projeto", global: "global", builtin: "incorporada" }[origin] || "global"
  }
  function renderSkillsList(skillsListData) {
    if (!skillsListData || typeof skillsListData !== "object") return
    const skills = (Array.isArray(skillsListData.skills) ? skillsListData.skills : []).filter(
      (s) => s && typeof s.name === "string" && s.name,
    )
    const headerText = "Skills · " + skills.length
    withScroll(() => {
      const box = h("div", "tools-list-block")
      const body = h("div", "tools-body")
      const head = h("button", "tool-line tools-head")
      head.type = "button"
      const headLabel = (open) => headerText + ". " + (open ? "Esconder skills" : "Mostrar skills")
      head.setAttribute("aria-expanded", "true")
      head.setAttribute("aria-label", headLabel(true))
      const dot = h("span", "tools-dot")
      dot.setAttribute("aria-hidden", "true")
      head.append(dot, h("span", "tool-verb", headerText))
      head.addEventListener("click", () => {
        const hidden = body.classList.toggle("hidden")
        head.setAttribute("aria-expanded", String(!hidden))
        head.setAttribute("aria-label", headLabel(!hidden))
      })
      box.append(head)
      for (const s of skills) {
        const origin = ["project", "global", "builtin"].includes(s.origin) ? s.origin : "global"
        const originLabel = skillOriginLabel(origin)
        const description = typeof s.description === "string" && s.description ? s.description : "Sem descrição."
        const location = typeof s.location === "string" ? s.location : ""
        const item = h("div", "tools-item")
        const row = h("button", "tool-line tools-row")
        row.type = "button"
        const rowLabel = (open) =>
          s.name + ". " + originLabel + ". " + (open ? "Esconder detalhes" : "Mostrar detalhes")
        row.setAttribute("aria-expanded", "false")
        row.setAttribute("aria-label", rowLabel(false))
        row.title = location || s.name
        row.append(h("span", "tool-verb tools-name", s.name))
        row.append(h("span", "tool-arg", description))
        row.append(h("span", "tool-extra skills-origin origin-" + origin, originLabel))
        const detail = h("div", "tool-expanded tools-detail hidden")
        detail.append(h("div", "label", "Descrição"))
        detail.append(h("pre", "tools-description", description))
        if (location) {
          detail.append(h("div", "label", "Ficheiro"))
          detail.append(h("div", "tools-params", location))
        }
        row.addEventListener("click", () => {
          const hidden = detail.classList.toggle("hidden")
          row.setAttribute("aria-expanded", String(!hidden))
          row.setAttribute("aria-label", rowLabel(!hidden))
        })
        item.append(row, detail)
        body.append(item)
      }
      if (skills.length === 0) body.append(h("div", "tool-child-empty", "Nenhuma skill carregada."))
      box.append(body)
      list.append(box)
    })
  }

  // ---------- agentes configurados (/agents, T52) ----------
  // A lista vem já convertida da extensão (src/core/agents.ts); o mesmo
  // bloco colapsável do /tools, tudo por textContent. Cada linha mostra o
  // nome, o modo, o modelo próprio (ou "modelo da conversa"), a descrição
  // (no detalhe expandido, com o resumo de permissões) e a origem. A
  // acção "Criar agente…" pede à extensão que abra (crie) o ficheiro.
  function agentModeLabel(mode) {
    return { primary: "primário", subagent: "subagente", all: "primário e subagente" }[mode] || "primário e subagente"
  }
  function renderAgentsList(agentsData) {
    if (!agentsData || typeof agentsData !== "object") return
    const agents = (Array.isArray(agentsData.agents) ? agentsData.agents : []).filter(
      (a) => a && typeof a.name === "string" && a.name,
    )
    const headerText = "Agentes · " + agents.length
    withScroll(() => {
      const box = h("div", "tools-list-block")
      const body = h("div", "tools-body")
      const head = h("button", "tool-line tools-head")
      head.type = "button"
      const headLabel = (open) => headerText + ". " + (open ? "Esconder agentes" : "Mostrar agentes")
      head.setAttribute("aria-expanded", "true")
      head.setAttribute("aria-label", headLabel(true))
      const dot = h("span", "tools-dot")
      dot.setAttribute("aria-hidden", "true")
      head.append(dot, h("span", "tool-verb", headerText))
      head.addEventListener("click", () => {
        const hidden = body.classList.toggle("hidden")
        head.setAttribute("aria-expanded", String(!hidden))
        head.setAttribute("aria-label", headLabel(!hidden))
      })
      box.append(head)
      for (const a of agents) {
        const mode = ["primary", "subagent", "all"].includes(a.mode) ? a.mode : "all"
        const modeLabel = agentModeLabel(mode)
        const description = typeof a.description === "string" && a.description ? a.description : "Sem descrição."
        const modelID = typeof a.modelID === "string" && a.modelID ? a.modelID : "modelo da conversa"
        const origin = a.builtIn === true ? "incorporado" : "personalizado"
        const item = h("div", "tools-item")
        const row = h("button", "tool-line tools-row")
        row.type = "button"
        const rowLabel = (open) =>
          a.name + ". " + modeLabel + ". " + modelID + ". " + (open ? "Esconder detalhes" : "Mostrar detalhes")
        row.setAttribute("aria-expanded", "false")
        row.setAttribute("aria-label", rowLabel(false))
        row.title = a.name
        row.append(h("span", "tool-verb tools-name", a.name))
        row.append(h("span", "tool-arg", description))
        row.append(h("span", "tool-extra skills-origin", modeLabel))
        const detail = h("div", "tool-expanded tools-detail hidden")
        detail.append(h("div", "label", "Modo"))
        detail.append(h("div", "tools-params", modeLabel))
        detail.append(h("div", "label", "Modelo"))
        detail.append(h("div", "tools-params", modelID))
        detail.append(h("div", "label", "Descrição"))
        detail.append(h("pre", "tools-description", description))
        const summary = typeof a.permissionSummary === "string" && a.permissionSummary ? a.permissionSummary : ""
        if (summary) {
          detail.append(h("div", "label", "Permissões"))
          detail.append(h("div", "tools-params", summary))
        }
        detail.append(h("div", "label", "Origem"))
        detail.append(h("div", "tools-params", origin))
        row.addEventListener("click", () => {
          const hidden = detail.classList.toggle("hidden")
          row.setAttribute("aria-expanded", String(!hidden))
          row.setAttribute("aria-label", rowLabel(!hidden))
        })
        item.append(row, detail)
        body.append(item)
      }
      if (agents.length === 0) body.append(h("div", "tool-child-empty", "Nenhum agente configurado."))
      const createBtn = h("button", "composer-agents-trace", "Criar agente…")
      createBtn.type = "button"
      createBtn.title = "Criar um agente novo em .opencode/agent/"
      createBtn.setAttribute("aria-label", "Criar agente")
      createBtn.addEventListener("click", () => post({ type: "createAgent" }))
      const actions = h("div", "agents-actions")
      actions.append(createBtn)
      body.append(actions)
      box.append(body)
      list.append(box)
    })
  }

  // ---------- copiar código e abrir ligações ----------
  list.addEventListener("click", (ev) => {
    const closest = ev.target.closest ? (sel) => ev.target.closest(sel) : () => null
    const ext = closest("button.external-link")
    if (ext && ext.dataset.url) {
      post({ type: "openExternal", url: ext.dataset.url })
      return
    }
    const fileRef = closest("button.file-ref")
    if (fileRef) {
      postOpenFile(fileRef.dataset.path || fileRef.textContent || "")
      return
    }
    const btn = closest("button.code-action")
    if (!btn) return
    const code = btn.closest(".codeblock")?.querySelector("code")
    if (!code) return
    const text = code.textContent || ""
    const action = btn.dataset.action || ""
    if (action === "copy") {
      const done = () => {
        btn.textContent = "Copiado"
        setTimeout(() => (btn.textContent = "Copiar"), 1200)
      }
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(text).then(done, () => {})
      }
      return
    }
    if (action === "insertCodeBlock") {
      post({ type: "insertCodeBlock", text, language: btn.dataset.language || "" })
    } else if (action === "applyCodeBlock") {
      post({
        type: "applyCodeBlock",
        text,
        language: btn.dataset.language || "",
        file: btn.dataset.file || "",
      })
    } else if (action === "runCodeBlock") {
      post({ type: "runCodeBlock", text, language: btn.dataset.language || "" })
    }
  })

  // ---------- mensagens da extensão ----------
  window.addEventListener("message", (ev) => {
    const m = ev.data
    if (!m || !m.type) return
    switch (m.type) {
      case "init": {
        applyModels(m.models, m.defaultModelID)
        // Agente da vista (T52): um nome primário guardado vale (qualquer
        // um, não só build/plan); sem ele, o predefinido da extensão. A
        // lista de primários e o activo da conversa chegam a seguir em
        // `agentsChanged`, que tem a última palavra.
        setAgent(agentCleanName(S.agent) || m.defaultAgent)
        // O modo vem da extensão (é ela quem auto-responde e o guarda só em
        // memória: "ask" em cada arranque, o actual se a vista for recriada
        // durante a mesma execução). Sem modo válido aí, fica o desta vista.
        // Não se devolve o que veio, e o agente de cima só muda se for plan.
        S.mode = isPermissionMode(m.mode) ? m.mode : isPermissionMode(S.mode) ? S.mode : "ask"
        if (S.mode === "plan") setAgent("plan")
        saveState()
        renderComposerBar()
        break
      }
      case "models":
        // Lista recalculada (T26): só o seletor muda, o resto fica como está.
        applyModels(m.models, m.defaultModelID)
        break
      case "modelAliases": {
        // T73: modelo real atrás de cada alias (substitui; vazia limpa).
        // Só se pinta a pílula do modelo, por textContent.
        const byID = {}
        if (Array.isArray(m.aliases)) {
          for (const a of m.aliases) {
            if (a && typeof a.modelID === "string" && a.modelID) {
              byID[a.modelID] = {
                model: typeof a.model === "string" && a.model ? a.model : null,
                detail: typeof a.detail === "string" ? a.detail : "",
              }
            }
          }
        }
        S.modelAliases = byID
        renderComposerBar()
        break
      }
      case "status":
        setStatus(m.state, m.message)
        break
      case "sessionReset":
        // A sessão desta conversa (T42): guardada já, para um separador
        // serializado voltar a ligar a esta mesma sessão após um reload.
        S.sessionID = m.sessionID || ""
        saveState()
        clearFindHighlights()
        list.textContent = ""
        S.parts.clear()
        S.blocks.clear()
        S.userBlocks.clear()
        S.editingMessageID = null
        S.permissions.clear()
        S.questions.clear()
        S.todos = []
        renderTodos()
        S.changes = []
        renderChanges()
        S.queue = []
        S.queuePaused = false
        renderQueue()
        S.lastUserText = ""
        renderUsage(null)
        // O reset apaga a barra do "Refazer"; o `redoAvailable` que a
        // extensão manda a seguir a um revert volta a mostrá-la.
        S.canRedo = false
        renderRedo()
        // Barra do compositor (T35): a sessão nova recomeça sem tempo nem
        // lista de subagentes; o `sessionTime` a seguir repõe o tempo.
        S.sessionStartedAt = undefined
        S.agentsOpen = false
        S.slashButtonDraft = null
        agentsPop.classList.add("hidden")
        // O menu do esforço fecha com a sessão (T41); o mapa por modelo
        // fica — o esforço é do modelo, não da sessão.
        S.effortOpen = false
        effortPop.classList.add("hidden")
        S.modeOpen = false
        modePop.classList.add("hidden")
        // O menu do agente fecha com a sessão (T52); a lista de primários
        // fica — é do servidor, não da sessão.
        S.agentPickerOpen = false
        agentPop.classList.add("hidden")
        renderComposerBar()
        S.toolExpanded.clear()
        S.toolFirstSeen.clear()
        S.toolFinishedAt.clear()
        S.turnTotals.clear()
        S.turnActions.clear()
        S.turnCreatedAt.clear()
        S.bookmarks = []
        S.bookmarkedIDs = new Set()
        // Barra do plano (T56): pertencia à sessão anterior; a extensão
        // repõe-na do histórico logo a seguir se esta sessão tiver um.
        S.planReview = null
        renderPlanReview()
        // A barra da quick chat (T60) é da conversa, não da sessão: um
        // reset de sessão dentro da quick chat não a esconde (a extensão
        // volta a confirmar com `quickChat` se ela deixar de ser efémera).
        // T59: o cartão pertencia à sessão anterior; a extensão mánda-o
        // de novo se a pergunta lateral continuar (nunca o repõe daqui).
        S.sideQuestion = null
        renderSideQuestion()
        // Leitura (T71): qualquer troca de sessão (nova sessão, abrir
        // outra da lista, undo/revert que remove o turno a ler) pára.
        stopSpeaking()
        S.dirty.clear()
        resetMention()
        list.append(h("div", "separator", m.label || "Nova sessão"))
        break
      case "redoAvailable":
        S.canRedo = !!m.available
        renderRedo()
        break
      case "slashCommands":
        if (Array.isArray(m.commands) && m.commands.length) {
          S.slashCommands = m.commands
          S.slashIndex = 0
          renderSlashMenu()
        }
        break
      case "agentsChanged":
        applyAgentsList(m.agents, m.agent)
        break
      case "agentsList":
        renderAgentsList(m.list)
        break
      case "agentChanged":
        setAgent(m.agent)
        break
      case "modeChanged":
        applyMode(m.mode, false)
        break
      case "modelChanged":
        S.model = m.modelID || S.model
        saveState()
        renderComposerBar()
        break
      case "effortChanged":
        // Esforço confirmado pela extensão (T41), chaveado por modelo: a
        // ordem das mensagens não importa, fica o último valor de cada modelo.
        if (typeof m.modelID === "string" && m.modelID) {
          if (typeof m.variant === "string" && m.variant) S.effortByModel[m.modelID] = m.variant
          else delete S.effortByModel[m.modelID]
        }
        renderComposerBar()
        break
      case "sessionTime":
        // Início da sessão (T35): substitui o anterior; sem data válida a
        // pílula de tempo esconde-se (sessão ainda sem mensagens). O tempo
        // volta a formatar-se a cada minuto no temporizador do fim.
        S.sessionStartedAt = composerValidStart(m.startedAt)
        updateSessionTime()
        break
      case "graphChanged":
        // Grafo do projeto (T45): substitui a fotografia anterior; a
        // idade recalcula-se a cada minuto a partir de `builtAt`.
        S.graph = m.graph && typeof m.graph === "object" ? m.graph : null
        S.graphBuilding = m.building === true
        updateGraphPill()
        break
      case "mcpChanged":
        // Servidores MCP (T53): substitui a fotografia anterior; a pílula
        // só aparece com falhados ou a precisar de autenticação.
        S.mcpServers = Array.isArray(m.servers) ? m.servers : []
        S.mcpSummary = m.summary && typeof m.summary === "object" ? m.summary : null
        updateMcpPill()
        break
      case "runningTasks":
        // T63: substitui a fotografia anterior; a pílula esconde-se com a
        // lista vazia. Só se pintam textos — a derivação vive na extensão.
        S.runningTasks = Array.isArray(m.tasks) ? m.tasks.filter((t) => t && typeof t.partID === "string") : []
        updateTasksPill()
        break
      case "scrollToPart":
        // T63: "Ver" de uma tarefa — foca o bloco da tool no chat.
        if (typeof m.partID === "string" && m.partID) focusSubagentBlock(m.partID)
        break
      case "outputStyleChanged":
        // Estilo de saída (T70): substitui o anterior; a pílula só aparece
        // com estilo ≠ "Padrão" (ver renderStyleStatus).
        S.outputStyleID = typeof m.styleID === "string" ? m.styleID : ""
        S.outputStyleLabel = typeof m.label === "string" ? m.label : ""
        renderStyleStatus()
        break
      case "statusLine":
        // Linha de estado personalizada (T70): texto já limpo pela extensão;
        // vazia esconde a linha na área compacta partilhada.
        S.statusLineText = typeof m.text === "string" ? m.text : ""
        renderStyleStatus()
        break
      case "dictationState":
        // Ditado (T71): o estado do microfone vem só da extensão.
        S.dictationRecording = m.recording === true
        updateMicState()
        if (typeof m.error === "string" && m.error) notice("error-notice", m.error)
        break
      case "dictatedText":
        // Ditado (T71): insere no cursor do compositor, nunca envia.
        insertDictatedText(m.text)
        break
      case "focusComposer":
        input.focus()
        break
      case "userMessage":
        userMessage(m)
        break
      case "userMessageID": {
        // O servidor já deu o id real à bolha enviada ao vivo (T17): troca-se
        // o id do bloco (data-*) e a chave do mapa, para o botão passar a
        // usar o id `msg_…`. Sem bloco com esse provisório (a vista foi
        // reposta/reset entretanto), ignora-se calado.
        const entry = S.userBlocks.get(m.tempID)
        if (!entry || typeof m.messageID !== "string" || !m.messageID) break
        S.userBlocks.delete(m.tempID)
        entry.ref.id = m.messageID
        entry.box.dataset.messageId = m.messageID
        S.userBlocks.set(m.messageID, entry)
        break
      }
      case "editUserMessage":
        // Resposta ao "Editar" (T54): abre o editor inline na bolha com
        // o texto original, os chips em leitura e as imagens reutilizadas.
        openEditEditor(m.messageID, m)
        break
      case "partUpdate":
        upsertPart(m.part, m.createdAt)
        break
      case "bookmarks":
        applyBookmarks(m.bookmarks)
        break
      case "planReview":
        // Barra de revisão do plano (T56): substitui a anterior, como os
        // `bookmarks`/`todos`; sem plano (`null`), esconde-a.
        S.planReview =
          m.review && typeof m.review === "object" && typeof m.review.messageID === "string" && m.review.messageID
            ? { messageID: m.review.messageID, opened: m.review.opened === true }
            : null
        renderPlanReview()
        break
      case "quickChat":
        // Barra da quick chat (T60): substitui a anterior; `false` (depois
        // de "Manter") esconde-a porque a conversa já é ordinária.
        S.quickChat = m.quick === true
        renderQuickBar()
        break
      case "scrollToMessage":
        scrollToMessage(m.messageID)
        break
      case "partDelta":
        deltaPart(m)
        break
      case "sideQuestion":
        // T59: fotografia do cartão /btw (substitui a anterior); null esconde-o.
        S.sideQuestion = m.card && typeof m.card === "object" ? m.card : null
        renderSideQuestion()
        break
      case "permission":
        addPermission(m.request)
        break
      case "permissionResolved": {
        const c = S.permissions.get(m.permissionID)
        if (c) c.remove()
        S.permissions.delete(m.permissionID)
        break
      }
      case "permissionFailed": {
        // A resposta não chegou ao servidor (T33): o clique tinha
        // desactivado os botões do cartão; volta a activá-los para nova
        // tentativa e mostra o erro da extensão. O pedido continua pendente.
        const c = S.permissions.get(m.permissionID)
        if (c) {
          for (const x of c.querySelectorAll("button")) x.disabled = false
        }
        if (typeof m.message === "string" && m.message) notice("error-notice", m.message)
        break
      }
      case "question":
        addQuestion(m.request)
        break
      case "questionResolved":
        resolveQuestion(m.questionID, m.answers)
        break
      case "questionFailed": {
        // A resposta não chegou: o cartão volta a ficar activo, com o erro.
        const q = S.questions.get(m.questionID)
        if (q) {
          q.sent = false
          q.card.classList.remove("q-sending")
          renderQuestion(q, 0)
        }
        if (typeof m.message === "string" && m.message) notice("error-notice", m.message)
        break
      }
      case "todos":
        S.todos = Array.isArray(m.todos) ? m.todos : []
        renderTodos()
        break
      case "diffComments": {
        const count = typeof m.count === "number" && m.count > 0 ? Math.floor(m.count) : 0
        // Only repaint the changes bar when the count actually changed.
        if (count !== (S.diffCommentsCount || 0)) {
          S.diffCommentsCount = count
          renderChanges()
        }
        break
      }
      case "fileChanges": {
        const prevChanges = Array.isArray(S.changes) ? S.changes : []
        const nextChanges = Array.isArray(m.files) ? m.files : []
        S.changes = nextChanges
        // Diff inline (T37): um bloco cujo ficheiro saiu da lista (Manter/
        // Desfazer, do bloco ou da barra) recolhe-se a uma linha; um
        // clique pendente cujo ficheiro continua na lista foi recusado
        // pela extensão — limpa a espera e repõe os botões. Um bloco
        // recém-chegado à lista re-renderiza para activar os botões.
        const inList = (list, file) =>
          list.some((it) => it && typeof it.file === "string" && sameDiffFileJs(it.file, file))
        const staleEntries = []
        for (const entry of S.parts.values()) {
          const part = entry && entry.part
          if (!part || part.type !== "tool" || !part.diff || typeof part.diff.file !== "string") continue
          if (S.diffResolved.has(part.id)) continue
          const pendingKind = S.diffPending.get(part.id)
          const still = inList(nextChanges, part.diff.file)
          const was = inList(prevChanges, part.diff.file)
          if (!still && was) {
            S.diffResolved.set(part.id, pendingKind === "undone" ? "undone" : "kept")
            S.diffPending.delete(part.id)
            staleEntries.push(entry)
          } else if (pendingKind && still) {
            S.diffPending.delete(part.id)
            staleEntries.push(entry)
          } else if (!pendingKind && !was && still) {
            staleEntries.push(entry)
          }
        }
        renderChanges()
        for (const entry of staleEntries) renderPart(entry)
        break
      }
      case "toolsList":
        renderToolsList(m.list)
        break
      case "skillsList":
        renderSkillsList(m.list)
        break
      case "queueChanged":
        S.queue = Array.isArray(m.items) ? m.items : []
        S.queuePaused = m.paused === true
        renderQueue()
        break
      case "queuedEdit":
        // "Editar" de um item em fila (T55): o texto volta ao input e os
        // chips voltam como chips normais (a extensão já os repôs no seu
        // mapa; aqui só se pinta o texto — os chips chegam no `chips` a
        // seguir). Um rascunho já escrito no input fica a seguir ao texto.
        {
          const text = typeof m.text === "string" ? m.text : ""
          const draft = S.shellMode || text.startsWith("! ") ? "" : input.value.trim()
          input.value = draft ? (text ? text + "\n\n" + draft : draft) : text
        }
        if (input.value.startsWith("! ")) {
          // Item de shell (T48): volta em modo shell com o comando limpo.
          applyShellMode(true)
          input.value = input.value.slice(2)
        } else if (S.shellMode) {
          applyShellMode(false)
        }
        autosize()
        updateSend()
        renderSlashMenu()
        updateMentionMenu()
        try {
          input.focus()
          input.setSelectionRange(input.value.length, input.value.length)
        } catch (err) {
          // Sem seleção disponível: o cursor fica onde o textarea o puser.
        }
        break
      case "restoreDraft":
        // Nota rápida (`#`, T66) cancelada ou falhada na extensão: o texto
        // volta ao compositor, mas só se ele ainda estiver vazio — um
        // rascunho novo nunca é pisado.
        if (typeof m.text === "string" && m.text !== "" && input.value.trim() === "") {
          input.value = m.text
          autosize()
          updateSend()
          try { input.focus() } catch (err) {}
        }
        break
      case "contextUsage":
        renderUsage(m.usage)
        break
      case "chips":
        renderChips(m.chips || [], chipsRow)
        chipsRow.classList.toggle("hidden", !(m.chips && m.chips.length))
        S.images = (m.chips || []).filter((c) => c.kind === "image").length
        updateImageWarning()
        updateSend()
        break
      case "implicitContext":
        S.implicitContext = m.suggestion || null
        renderImplicitContext()
        break
      case "mentionResults": {
        const query = typeof m.query === "string" ? m.query : null
        if (query === null) break
        const fragment = currentMention()
        // Ignora respostas obsoletas: outra query já está pendente/atual, o
        // menu foi fechado (enviar, foco, sessão) ou o fragmento dispensado.
        if (!fragment || fragment.query !== query || S.mentionPendingQuery !== query) break
        if (mentionDismissed(fragment) || slashFiltered() !== null) {
          S.mentionPendingQuery = null
          break
        }
        S.mentionResults = (Array.isArray(m.files) ? m.files.filter((f) => typeof f === "string") : []).slice(
          0,
          MENTION_MAX_RESULTS,
        )
        // T58: itens ricos quando a extensão os manda; senão `files` são ficheiros.
        S.mentionItems = Array.isArray(m.items)
          ? m.items
              .filter((it) => it && typeof it === "object" && typeof it.kind === "string" && typeof it.label === "string")
              .map((it) => ({
                kind: it.kind,
                label: it.label,
                detail: typeof it.detail === "string" ? it.detail : undefined,
                value: typeof it.value === "string" ? it.value : undefined,
                symbol: typeof it.symbol === "string" ? it.symbol : undefined,
                line: typeof it.line === "number" ? it.line : undefined,
                symbolKind: typeof it.symbolKind === "string" ? it.symbolKind : undefined,
              }))
          : []
        S.mentionResultsQuery = query
        S.mentionPendingQuery = null
        S.mentionIndex = 0
        renderMentionMenu()
        break
      }
      case "navigate":
        findNavigate(m.action)
        break
      case "noticeRow":
        renderNoticeRow(m.level, m.text)
        break
      case "error":
        notice("error-notice", m.message)
        break
    }
  })

  // ---------- "Perguntar sobre isto" (T59) ----------
  // Seleção de texto dentro de uma mensagem do assistente mostra um botão
  // pequeno; clicar pré-preenche o compositor com "/btw " + a citação
  // formatada (formatBtwQuoteJs, cópia de core/sideQuestions.ts). O botão
  // usa mousedown com preventDefault — não rouba o foco do input nem
  // quebra a cópia normal (a seleção fica intacta até ao clique).
  const btwQuoteBtn = h("button", "btw-quote-btn hidden", "Perguntar sobre isto")
  btwQuoteBtn.type = "button"
  btwQuoteBtn.title = "Perguntar sobre isto (pergunta lateral /btw)"
  btwQuoteBtn.setAttribute("aria-label", "Perguntar sobre isto")
  document.body.append(btwQuoteBtn)
  let btwQuoteText = ""
  function hideBtwQuoteBtn() {
    btwQuoteText = ""
    btwQuoteBtn.classList.add("hidden")
  }
  function updateBtwQuoteBtn() {
    const sel = window.getSelection ? window.getSelection() : null
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
      hideBtwQuoteBtn()
      return
    }
    const text = sel.toString()
    const range = sel.getRangeAt(0)
    const anchor = range.commonAncestorContainer
    const anchorEl = anchor && anchor.nodeType === 1 ? anchor : anchor && anchor.parentElement
    const msgEl = anchorEl && anchorEl.closest ? anchorEl.closest(".msg.assistant") : null
    if (!msgEl || !text || text.trim() === "") {
      hideBtwQuoteBtn()
      return
    }
    const quoted = formatBtwQuoteJs(text)
    if (!quoted) {
      hideBtwQuoteBtn()
      return
    }
    btwQuoteText = quoted
    const rect = range.getBoundingClientRect()
    btwQuoteBtn.classList.remove("hidden")
    btwQuoteBtn.style.left = Math.max(4, rect.left) + "px"
    btwQuoteBtn.style.top = Math.max(4, rect.top - 30) + "px"
  }
  document.addEventListener("selectionchange", updateBtwQuoteBtn)
  btwQuoteBtn.addEventListener("mousedown", (e) => {
    e.preventDefault()
  })
  btwQuoteBtn.addEventListener("click", () => {
    const prefill = btwQuoteText
    hideBtwQuoteBtn()
    if (window.getSelection) window.getSelection().removeAllRanges()
    if (!prefill) return
    const draft = input.value.trim()
    input.value = draft ? prefill + "\n\n" + draft : prefill
    if (S.shellMode) applyShellMode(false)
    autosize()
    updateSend()
    renderSlashMenu()
    try {
      input.focus()
      input.setSelectionRange(input.value.length, input.value.length)
    } catch (err) {
      // Sem seleção disponível no textarea: o cursor fica onde o navegador o puser.
    }
  })
  document.addEventListener("mousedown", (e) => {
    if (e.target === btwQuoteBtn) return
    if (!btwQuoteBtn.classList.contains("hidden")) hideBtwQuoteBtn()
  })

  setAgent(S.agent || "build")
  applyMode(S.mode, false)
  updateSend()
  updateMicState()
  renderComposerBar()
  // A pílula de tempo actualiza-se a cada minuto sobre o início guardado.
  setInterval(updateSessionTime, 60000)
  // A duração das linhas `task` a correr actualiza-se ao segundo (T36).
  setInterval(tickToolDurations, 1000)
  post({ type: "ready" })
})()
