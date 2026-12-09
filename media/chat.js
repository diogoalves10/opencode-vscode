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
    { name: "plan", description: "Mudar para o agente plan", source: "builtin" },
    { name: "build", description: "Mudar para o agente build", source: "builtin" },
    { name: "undo", description: "Desfazer a última mensagem", source: "builtin" },
    { name: "redo", description: "Refazer a última mensagem desfeita", source: "builtin" },
    { name: "init", description: "Criar ou atualizar o AGENTS.md", source: "builtin" },
  ]

  const S = {
    models: [],
    model: saved.model || "",
    agent: saved.agent || "",
    busy: false,
    slashCommands: BUILTIN_SLASH_COMMANDS.map((c) => ({ ...c })),
    slashIndex: 0,
    slashDismissedFor: null,
    parts: new Map(), // partID -> { part, el }
    blocks: new Map(), // messageID -> elemento do bloco
    permissions: new Map(), // permissionID -> elemento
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
    vscode.setState({ model: S.model, agent: S.agent })
  }
  function fmtNum(n) {
    return typeof n === "number" ? n.toLocaleString("pt-PT") : null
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
      const fence = /^\s*```\s*([\w+#.-]*)\s*$/.exec(line)
      if (fence) {
        flushPara()
        flushList()
        const code = []
        i++
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++])
        i++ // fecha a cerca (ou fim do texto em streaming)
        out.push(
          '<div class="codeblock"><div class="codehead"><span class="lang">' +
            esc(fence[1] || "código") +
            '</span><button type="button" class="copy">Copiar</button></div><pre><code>' +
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

  // ---------- DOM base ----------
  const app = document.getElementById("app")
  app.textContent = ""

  const header = h("div", "header")
  const dot = h("span", "dot starting")
  const statusText = h("span", "status-text", "A iniciar…")
  const statusWrap = h("div", "status")
  statusWrap.append(dot, statusText)
  const modelSel = h("select", "model")
  modelSel.title = "Modelo"
  modelSel.setAttribute("aria-label", "Modelo")
  const agentWrap = h("div", "agents")
  const agentBtns = {}
  for (const [id, label] of [["build", "Build"], ["plan", "Plan"]]) {
    const b = h("button", "agent-btn", label)
    b.type = "button"
    b.addEventListener("click", () => setAgent(id))
    agentBtns[id] = b
    agentWrap.append(b)
  }
  const newBtn = h("button", "icon-btn", "Nova")
  newBtn.type = "button"
  newBtn.title = "Nova sessão"
  newBtn.addEventListener("click", () => post({ type: "newSession" }))
  const sessionsBtn = h("button", "icon-btn", "Sessões")
  sessionsBtn.type = "button"
  sessionsBtn.title = "Sessões"
  sessionsBtn.addEventListener("click", () => post({ type: "listSessions" }))
  header.append(statusWrap, modelSel, agentWrap, sessionsBtn, newBtn)

  const list = h("div", "messages")
  list.setAttribute("role", "log")
  const chipsRow = h("div", "chips hidden")
  const slashMenu = h("div", "slash-menu hidden")
  slashMenu.setAttribute("role", "listbox")
  slashMenu.setAttribute("aria-label", "Slash commands")
  const footer = h("div", "footer")
  const input = h("textarea", "input")
  input.rows = 2
  input.placeholder = "Escreve uma mensagem… (Enter envia, Shift+Enter nova linha)"
  input.setAttribute("aria-label", "Mensagem")
  const sendBtn = h("button", "send", "Enviar")
  sendBtn.type = "button"
  footer.append(input, sendBtn)
  app.append(header, list, chipsRow, slashMenu, footer)

  // ---------- estado UI ----------
  function setAgent(a) {
    S.agent = a
    for (const k in agentBtns) {
      const on = k === a
      agentBtns[k].classList.toggle("active", on)
      agentBtns[k].setAttribute("aria-pressed", String(on))
    }
    saveState()
  }
  modelSel.addEventListener("change", () => {
    S.model = modelSel.value
    saveState()
  })

  function updateSend() {
    if (S.busy) {
      sendBtn.textContent = "Parar"
      sendBtn.classList.add("stop")
      sendBtn.disabled = false
    } else {
      sendBtn.textContent = "Enviar"
      sendBtn.classList.remove("stop")
      sendBtn.disabled = !input.value.trim()
    }
  }
  function sendSlash(name, args) {
    post({ type: "slash", name, args: args || "", modelID: S.model, agent: S.agent || "build" })
    input.value = ""
    S.slashIndex = 0
    S.slashDismissedFor = null
    autosize()
    updateSend()
    renderSlashMenu()
  }
  function send() {
    const text = input.value.trim()
    if (!text) return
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
    if (S.busy) return
    post({ type: "send", text, modelID: S.model, agent: S.agent || "build" })
    input.value = ""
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
    if (!items) {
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
  function autosize() {
    input.style.height = "auto"
    input.style.height = Math.min(input.scrollHeight, 160) + "px"
  }
  sendBtn.addEventListener("click", () => (S.busy ? post({ type: "abort" }) : send()))
  input.addEventListener("input", () => {
    autosize()
    updateSend()
    S.slashIndex = 0
    if (S.slashDismissedFor !== null && input.value !== S.slashDismissedFor) S.slashDismissedFor = null
    renderSlashMenu()
  })
  input.addEventListener("keydown", (e) => {
    if (e.isComposing) return
    const menuVisible = !slashMenu.classList.contains("hidden")
    if (menuVisible && e.key === "Escape") {
      e.preventDefault()
      S.slashDismissedFor = input.value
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
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault()
      send()
    }
  })

  function setStatus(state, message) {
    const labels = { starting: "A iniciar…", ready: "Pronto", busy: "A trabalhar…", idle: "Pronto" }
    dot.className = "dot " + state
    statusText.textContent = state === "error" ? message || "Erro" : labels[state] || state
    S.busy = state === "busy"
    updateSend()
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

  // ---------- chips ----------
  function renderChips(chips, target) {
    target.textContent = ""
    for (const c of chips) {
      const p = h("span", "chip " + c.kind)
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

  // ---------- mensagens ----------
  function userMessage(m) {
    withScroll(() => {
      const box = h("div", "msg user")
      box.append(h("div", "text", m.text))
      if (m.chips && m.chips.length) {
        const row = h("div", "chips inline")
        renderChips(m.chips, row)
        box.append(row)
      }
      list.append(box)
    })
  }

  function blockFor(messageID) {
    let b = S.blocks.get(messageID)
    if (!b) {
      b = h("div", "msg assistant")
      S.blocks.set(messageID, b)
      list.append(b)
    }
    return b
  }

  const FILE_RE =
    /(?:[\w@.~\-]*[\/\\][\w@.~\-\/\\]*\.\w{1,8}|[\w@.\-]+\.\w{1,8})(?::\d+-\d+|:\d+|#L\d+-\d+|#L\d+)?/
  function fileFrom(s) {
    if (!s) return null
    const m = FILE_RE.exec(s)
    return m ? m[0] : null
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
      case "tool": {
        const open = el.querySelector("details")?.open
        el.textContent = ""
        const head = h("div", "tool-head")
        if (p.status === "running" || p.status === "pending") head.append(h("span", "spinner"))
        head.append(h("span", "tool-name", p.tool))
        const f = fileFrom(p.title)
        if (p.title) head.append(f ? fileLink(f, p.title) : h("span", "tool-title", p.title))
        head.append(h("span", "badge " + p.status, statusPt(p.status)))
        el.append(head)
        if (p.input || p.output) {
          const d = h("details", "tool-body")
          d.append(h("summary", null, "Detalhes"))
          if (p.input) {
            d.append(h("div", "label", "Entrada"), h("pre", null, p.input))
          }
          if (p.output) {
            d.append(h("div", "label", p.status === "error" ? "Erro" : "Saída"), h("pre", p.status === "error" ? "err" : null, p.output))
          }
          if (open) d.open = true
          el.append(d)
        }
        break
      }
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
      case "step-finish": {
        const bits = []
        if (typeof p.cost === "number") bits.push("custo $" + p.cost.toFixed(4))
        const t = p.tokens
        if (t) {
          if (fmtNum(t.input) != null) bits.push("in " + fmtNum(t.input))
          if (fmtNum(t.output) != null) bits.push("out " + fmtNum(t.output))
          if (fmtNum(t.cacheRead) != null) bits.push("cache " + fmtNum(t.cacheRead))
        }
        el.textContent = bits.join(" · ")
        el.classList.toggle("hidden", !bits.length)
        break
      }
    }
  }
  function statusPt(s) {
    return { pending: "pendente", running: "a correr", completed: "concluído", error: "erro" }[s] || s
  }

  function partClass(t) {
    return "part " + t.replace("-", "_")
  }

  function upsertPart(part) {
    let e = S.parts.get(part.id)
    if (!e) {
      e = { part, el: h("div", partClass(part.type)) }
      S.parts.set(part.id, e)
      withScroll(() => blockFor(part.messageID).append(e.el))
    } else {
      e.part = part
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
      for (const id of ids) {
        const e = S.parts.get(id)
        if (e) renderPart(e)
      }
    })
  }

  // ---------- permissões ----------
  function addPermission(r) {
    if (S.permissions.has(r.id)) return
    withScroll(() => {
      const card = h("div", "permission")
      card.setAttribute("role", "alertdialog")
      card.append(h("div", "perm-title", r.title))
      card.append(h("div", "perm-type", "Tipo: " + r.type))
      if (r.detail) card.append(h("pre", null, r.detail))
      const row = h("div", "perm-actions")
      for (const [resp, label, cls] of [
        ["once", "Permitir uma vez", "primary"],
        ["always", "Permitir sempre", "secondary"],
        ["reject", "Rejeitar", "danger"],
      ]) {
        const b = h("button", "btn " + cls, label)
        b.type = "button"
        b.addEventListener("click", () => {
          for (const x of row.querySelectorAll("button")) x.disabled = true
          post({ type: "permissionReply", permissionID: r.id, sessionID: r.sessionID, response: resp })
        })
        row.append(b)
      }
      card.append(row)
      S.permissions.set(r.id, card)
      list.append(card)
    })
  }

  function notice(cls, text) {
    withScroll(() => list.append(h("div", cls, text)))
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
    const btn = closest("button.copy")
    if (!btn) return
    const code = btn.closest(".codeblock")?.querySelector("code")
    if (!code) return
    const done = () => {
      btn.textContent = "Copiado"
      setTimeout(() => (btn.textContent = "Copiar"), 1200)
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(code.textContent).then(done, () => {})
    }
  })

  // ---------- mensagens da extensão ----------
  window.addEventListener("message", (ev) => {
    const m = ev.data
    if (!m || !m.type) return
    switch (m.type) {
      case "init": {
        S.models = m.models || []
        modelSel.textContent = ""
        for (const o of S.models) {
          const opt = h("option", null, o.label)
          opt.value = o.modelID
          modelSel.append(opt)
        }
        const has = (id) => S.models.some((o) => o.modelID === id)
        S.model = has(S.model) ? S.model : m.defaultModelID
        modelSel.value = S.model
        setAgent(S.agent === "build" || S.agent === "plan" ? S.agent : m.defaultAgent)
        break
      }
      case "status":
        setStatus(m.state, m.message)
        break
      case "sessionReset":
        list.textContent = ""
        S.parts.clear()
        S.blocks.clear()
        S.permissions.clear()
        S.dirty.clear()
        list.append(h("div", "separator", m.label || "Nova sessão"))
        break
      case "slashCommands":
        if (Array.isArray(m.commands) && m.commands.length) {
          S.slashCommands = m.commands
          S.slashIndex = 0
          renderSlashMenu()
        }
        break
      case "agentChanged":
        setAgent(m.agent)
        break
      case "modelChanged":
        S.model = m.modelID || S.model
        if (S.models.some((o) => o.modelID === S.model)) modelSel.value = S.model
        saveState()
        break
      case "userMessage":
        userMessage(m)
        break
      case "partUpdate":
        upsertPart(m.part)
        break
      case "partDelta":
        deltaPart(m)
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
      case "chips":
        renderChips(m.chips || [], chipsRow)
        chipsRow.classList.toggle("hidden", !(m.chips && m.chips.length))
        break
      case "error":
        notice("error-notice", m.message)
        break
    }
  })

  setAgent(S.agent || "build")
  updateSend()
  post({ type: "ready" })
})()
