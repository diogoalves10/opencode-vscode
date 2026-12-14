# Plano v0.3: correções e paridade com Claude Code e Copilot

Revisão: 2026-12-09. Prazo duro: **2026-12-15 23:59 PT** (fim do Muse Ember grátis).

## Como é executado

- **Workers:** cada tarefa é feita por um worker headless (`claude -p`) que passa por um proxy local compatível com OpenAI com o modelo `muse-ember` (Meta Muse Ember 1.1). Os subagents dos workers também usam `muse-ember`. Nada vai ao OpenCode Go nem à Anthropic.
- **Harness:** `harness/run-task.ps1 -Task <ID>`. Gera as definições do worker, corre-o com permissões limitadas, depois corre as gates (`typecheck`, `build`, `test`) fora do worker e guarda o log em `harness/runs/`.
- **Orquestrador:** a sessão principal. Não escreve código das tarefas. Escolhe a tarefa seguinte, revê o diff e o relatório, e aceita (commit local) ou devolve ao worker com correções (`-Feedback`). Uma tarefa só é aceite com as gates verdes e o diff revisto.
- **Regras do worker:** `AGENTS.md`.

Cada tarefa abaixo é pequena de propósito: um worker, poucos ficheiros, critérios verificáveis.

## Fase 1: correções e base de testes

### T01 Codificação e metadados
- `package.json` está gravado com acentos estragados (`sessÃ£o`, `executÃ¡vel`, `sÃ³`). Reescreve-o em UTF-8 sem BOM, com indentação de 2 espaços e o texto correto em pt-PT. Mantém todas as chaves e valores.
- `README.md`: o comando de instalação usa `opencode-chat-0.1.0.vsix`; passa a `<versão>`. Na lista de perfis do proxy, acrescenta `ember-sub`.
- **Aceite quando:** `node -e "JSON.parse(require('fs').readFileSync('package.json','utf8'))"` passa, não há `Ã` em nenhum ficheiro de `src/`, `media/`, `package.json` e `README.md`, e as gates passam.

### T02 Base de testes unitários
- Cria `src/core/` sem imports de `vscode` e move para lá a lógica pura:
  - `src/core/model.ts`: `parseModelID("gateway/executor", fallbackProvider)` → `{ providerID, modelID }` (a lógica que está em `ChatViewProvider.send`).
  - `src/core/paths.ts`: `isInsideFolders(target, folders, platform)` e `parseFileRef("@src/a.ts#L10-20")` → `{ path, startLine?, endLine? }` (a lógica de `openFile`).
  - `src/core/events.ts`: `toUiPart`, `toPermissionRequest`, `errText`, `truncate`, `safeJson` (vindos de `opencodeClient.ts`).
  - Os ficheiros de origem passam a importar de `src/core/`. O comportamento não muda.
- Acrescenta `"test": "node --test test/unit/"` ao `package.json` (Node 24 corre `.ts` sem compilar; se não correr, usa `node --experimental-strip-types --test`).
- Escreve testes em `test/unit/` para cada função acima: casos normais, `#L10`, `#L10-20`, caminhos fora do workspace, `..`, maiúsculas no Windows, erros do SDK com `data.message`.
- **Aceite quando:** `npm test` passa com 15 testes ou mais e as gates passam.

### T03 Erros de limite: mensagem certa e ação certa
- Hoje qualquer limite mostra "Limite do OpenCode Go atingido" e cancela o pedido, mesmo quando o modelo é `gateway/muse-ember` ou o 429 é só um limite por minuto.
- Em `src/core/events.ts`, cria `classifyRetry(message, reason)` → `"quota" | "rate" | "other"`:
  - `quota`: `usage limit`, `GoUsageLimitError`, `account_rate_limit` → cancela, como hoje.
  - `rate`: `429`, `rate limit`, `Too Many Requests` sem "usage limit" → não cancela; mostra "Limite por minuto, a repetir…" uma só vez.
- A mensagem de quota usa o provider do modelo em uso (passado pelo `ChatViewProvider` à bridge). Exemplo: "Limite de quota atingido (gateway/muse-ember): … Pedido cancelado."
- Os testes passam também pelo `tsc`: cria `tsconfig.test.json` (estende o `tsconfig.json`, inclui `test/**/*.ts`, `allowImportingTsExtensions`) e muda o script `typecheck` para `tsc --noEmit && tsc --noEmit -p tsconfig.test.json`.
- **Aceite quando:** testes unitários cobrem os três casos com mensagens reais (a do Go, registada num log de proxy local: `OpenCode Go usage limit reached (5-hour, resets in 1h 4m)`), e as gates passam.

### T04 Permissões pendentes não se perdem
- O SDK v1 não tem endpoint para listar permissões pendentes, por isso, quando o webview é recriado, um pedido de permissão em aberto desaparece e a sessão fica presa.
- No `ChatViewProvider`, guarda as permissões recebidas (`permission`) num `Map` até chegar `permissionResolved`, ou até a sessão mudar. Em `onReady` e em `resync`, volta a enviá-las ao webview.
- O webview não deve duplicar um pedido que já está a mostrar (usa o `permissionID`).
- **Aceite quando:** a lógica do mapa está em `src/core/` com testes (acrescentar, resolver, trocar de sessão, repor) e as gates passam.

### T05 Links e caminhos clicáveis
- No `media/chat.js`, os URLs aparecem como `<span class="link">` mas não fazem nada. Passam a abrir com uma mensagem nova `openExternal` (só `http:`/`https:`, validado na extensão).
- Referências a ficheiros no texto do assistente (`src/a.ts`, `src/a.ts:42`, `@src/a.ts#L10-20`) ficam clicáveis e abrem com `openFile`. O `openFile` passa a ir para a linha indicada.
- Usa o `parseFileRef` de T02.
- Corrige `isInsideFolders`: um caminho relativo `..foo/a.ts` (pasta cujo nome começa por `..`) está dentro. Só `..` ou `../…` contam como fora. Acrescenta o teste.
- **Aceite quando:** o protocolo tem `openExternal` dos dois lados, o `openFile` vai à linha, os testes do `parseFileRef` cobrem `:42`, e as gates passam.

### T06 Teste e2e da ferramenta com Ember
- Cria `test/e2e/server-smoke.mjs`, que corre o OpenCode de verdade:
  1. copia `test/e2e/fixture/` para `test/e2e/.work/<timestamp>/`;
  2. arranca `opencode serve --port 4097` nessa pasta, com `OPENCODE_SERVER_PASSWORD`;
  3. cria uma sessão e envia, com `gateway/muse-ember` e o agente `build`: "Cria o ficheiro hello.txt com o texto ola";
  4. aprova as permissões que chegarem (`once`);
  5. espera por `session.idle` (timeout de 180 s) e verifica que `hello.txt` existe e que houve pelo menos uma part `tool`;
  6. pára o servidor (árvore de processos no Windows) e sai com código 0 ou 1.
- Usa `src/core/events.ts` para converter os eventos, se possível, para testar a mesma conversão da extensão.
- Acrescenta `"test:e2e": "node test/e2e/server-smoke.mjs"`. Não entra em `npm test` (custa pedidos e precisa do proxy).
- **Aceite quando:** `npm run test:e2e` passa com o proxy a correr. O orquestrador corre-o.

### T06b E2E: caminho das permissões
- No T06 o servidor não pediu permissões, por isso a aprovação nunca foi testada.
- Acrescenta um segundo cenário ao `server-smoke.mjs` (ou um flag `--permissions`) que arranca o servidor com uma config que obriga a pedir: `OPENCODE_CONFIG_CONTENT='{"permission":{"edit":"ask","bash":"ask"}}'` (confirma o nome da variável e o formato no binário ou na doc do OpenCode 1.19.6; se não existir, escreve `opencode.json` na pasta `.work`).
- Verifica que chega pelo menos um `permission.updated`, que a resposta `once` é aceite, que o ficheiro é criado e que chega o `permission.replied`.
- `npm run test:e2e` corre os dois cenários.
- **Aceite quando:** o orquestrador corre `npm run test:e2e` e os dois cenários passam.

### T07 Permissões do servidor real (crítico, encontrado pelo e2e T06b)
- O `opencode` 1.19.6 instalado emite `permission.asked` com `{id, sessionID, permission, patterns, metadata, always, tool?}` e `permission.replied` com `{sessionID?, requestID, reply}`. A bridge só trata `permission.updated` / `permission.replied {permissionID, response}`, por isso os pedidos nunca aparecem no chat e a sessão fica presa.
- Em `src/core/events.ts`, cria conversores puros e tolerantes às duas formas: `toPermissionRequestAny(props)` (v1 `permission.updated` e `permission.asked`; `type` = `permission` ou `type`; `title` construído a partir de `permission`, `patterns` e `metadata.filepath` quando não existir; `detail` = `patterns` juntos ou `metadata.command`) e `permissionReplied(props)` → `{ sessionID?, permissionID }` (`permissionID` ou `requestID`).
- Em `OpencodeBridge.mapEvent`, trata `permission.asked` em `mapUntyped` e aceita as duas formas de `permission.replied`. A resposta continua a usar o endpoint v1 (`postSessionIdPermissionsPermissionId`), que o e2e T06b provou funcionar.
- Testes unitários com os payloads reais do log do e2e (`harness/runs/T06b-*.log` ou o relatório T06b), incluindo o `metadata.diff`, que tem de ser truncado.
- **Aceite quando:** os testes e as gates passam, e o orquestrador confirma com o e2e de permissões que a conversão da extensão produz um `PermissionRequest` válido (o e2e usa `src/core/events.ts`).

### T06c Isolar o e2e do repositório (crítico, incidente T11)
- Incidente: o e2e corria em `test/e2e/.work/`, dentro do repositório git. O OpenCode usa a raiz do git como projeto, e o `session.unrevert` repôs um snapshot antigo do repositório inteiro, apagando trabalho por fazer commit (log do OpenCode: `unreverting` e depois `restore commit=…` às 20:43:01Z).
- A pasta de trabalho passa a ser `os.tmpdir()/opencode-vscode-e2e/<timestamp>/`, fora de qualquer repositório.
- Guarda no arranque: se `git rev-parse --show-toplevel` funcionar na pasta de trabalho, o e2e aborta com erro antes de arrancar o servidor.
- Remove `test/e2e/.work/` do `.gitignore` e do código, e atualiza as mensagens e o relatório.
- **Aceite quando:** o orquestrador corre `npm run test:e2e`, os cenários passam e `git status` fica igual antes e depois.

## Fase 2: paridade com o Claude Code

### T10 Sessões: lista, retomar, persistir
- A sessão ativa guarda-se em `workspaceState` e é reposta ao reabrir o VS Code, com o histórico.
- Comando e botão "Sessões": `QuickPick` com `session.list` (título, data), para retomar ou apagar (`session.delete`, com confirmação).
- **Aceite quando:** o protocolo e a bridge têm `listSessions`, `deleteSession` e `switchSession`, há testes para a ordenação e formatação da lista em `src/core/`, e as gates passam.

### T11 Slash commands
- Com `/` no início do input aparece um menu filtrável: `/new`, `/sessions`, `/compact` (`session.summarize`), `/model`, `/plan` e `/build`, `/undo` (`session.revert` da última mensagem), `/redo` (`session.unrevert`), `/init` (`session.init`, cria o `AGENTS.md`), e os comandos do projeto vindos de `GET /command` (`session.command`).
- Setas, Enter e Tab escolhem; Esc fecha.
- **Aceite quando:** o parser `parseSlash(text)` está em `src/core/` com testes, os comandos funcionam e as gates passam.

### T12 Menções `@` com autocomplete
- Ao escrever `@`, o webview pede sugestões à extensão (`find.files` do SDK, com debounce de 150 ms e no máximo 20 resultados). A escolha vira um chip de ficheiro (o mesmo formato de `fileToPart`).
- **Aceite quando:** o protocolo tem `mentionQuery`/`mentionResults`, a navegação é por teclado, e as gates passam.

### T13 Lista de tarefas (todo) ao vivo
- Mostra a lista de todo do agente acima do input: eventos `todo.updated` (confirma o nome em `types.gen.d.ts`), ou `session.todo` ao ressincronizar. Estados: pendente, em curso, feito. Colapsável.
- **Aceite quando:** a conversão do todo está em `src/core/` com testes e as gates passam.

### T14 Modos de permissão
- Um seletor de modo, como no Claude Code: **Perguntar** (hoje), **Aceitar edições** (responde `always` às permissões `edit` desta sessão automaticamente), **Plan** (agente `plan`). `Shift+Tab` no input muda de modo.
- `bash` nunca é aprovado automaticamente.
- **Aceite quando:** a decisão `autoReply(mode, permissionType)` está em `src/core/` com testes e as gates passam.

### T15 Contexto e custo
- No cabeçalho: tokens da última resposta (input + cache) contra o limite de contexto do modelo (de `config.providers`), em percentagem, e o custo acumulado da sessão.
- A partir de 80% aparece um aviso com um botão para `/compact`.
- **Aceite quando:** o cálculo está em `src/core/` com testes e as gates passam.

### T16 Subagents visíveis
- Uma tool `task` mostra um bloco colapsável com a sessão filha (`session.children`): título, estado e as tools usadas.
- **Aceite quando:** as gates passam e o orquestrador confirma no e2e com um prompt que use a tool `task`.

### T17 Checkpoints
- Cada mensagem do utilizador tem a ação "Voltar a este ponto" (`session.revert` com `messageID`, com confirmação). Depois de voltar, aparece "Refazer" (`session.unrevert`).
- **Aceite quando:** o protocolo está atualizado dos dois lados e as gates passam.

### T18 Fila de mensagens e teclas
- Com o agente ocupado, Enter põe a mensagem em fila (visível, removível), e esta é enviada quando o estado passa a `idle`. `Esc` no input pára o agente. `↑` com o input vazio recupera a última mensagem.
- **Aceite quando:** a lógica da fila está em `src/core/` com testes e as gates passam.

## Fase 3: paridade com o Copilot

### T20 Revisão de alterações (working set)
- Uma secção "Alterações" lista os ficheiros mudados pela sessão (`session.diff`), com `+`/`-`. Cada ficheiro tem:
  - **Ver diff:** `vscode.diff` entre o conteúdo antes (documento virtual com esquema `opencode-before:`) e o ficheiro atual;
  - **Manter:** tira-o da lista;
  - **Desfazer:** repõe o conteúdo antes, com confirmação.
- **Aceite quando:** o provider do documento virtual e a lógica da lista estão implementados, há testes do modelo da lista em `src/core/`, e as gates passam.

### T21 Contexto implícito
- Como no Copilot: o ficheiro ativo aparece como chip sugerido (esbatido), que se ativa com um clique. A seleção ativa substitui-o. Uma definição `opencodeChat.implicitContext` (true por defeito) liga e desliga.
- **Aceite quando:** as gates passam.

### T22 Inline chat (Ctrl+I)
- `Ctrl+I` no editor abre um `InputBox` e envia "<instrução>" com a seleção (ou o ficheiro) como contexto, com o agente `build`. No fim, abre o diff do ficheiro (reutiliza T20).
- **Aceite quando:** o comando e a tecla estão registados e as gates passam.

### T23 Code actions
- Um `CodeActionProvider` para diagnósticos: "Corrigir com OpenCode" envia a mensagem do erro, o ficheiro e as linhas. Para a seleção: "Explicar com OpenCode".
- **Aceite quando:** as gates passam.

### T24 Ações nos blocos de código
- Cada bloco de código tem: **Copiar** (já existe), **Inserir no cursor**, **Aplicar ao ficheiro** (se o bloco tiver um caminho na linha de cima ou na info string, abre o diff antes de gravar) e **Correr no terminal** (só `bash`, `sh`, `powershell`, `ps1`, `cmd`; pede confirmação).
- **Aceite quando:** as mensagens estão no protocolo e as gates passam.

### T25 Mensagem de commit
- Um botão na vista Source Control (`scm/title`) gera a mensagem de commit a partir de `git diff --cached` (ou do diff total, se não houver nada em stage), com o modelo `gateway/trivial`, numa sessão temporária que depois é apagada. O resultado vai para a caixa de input do repositório (API `vscode.git`).
- **Aceite quando:** as gates passam.

### T26 Modelos dinâmicos e barra de estado
- O seletor de modelos passa a usar `config.providers` (os providers configurados no OpenCode). A lista `opencodeChat.models` só filtra e ordena.
- Barra de estado: estado do servidor e modelo ativo; um clique foca o chat.
- **Aceite quando:** as gates passam.

## Fase 4: qualidade e entrega

### T30 Teste de integração no VS Code real
- `@vscode/test-electron` (dev dependency) com `test/integration/`: abre a fixture, ativa a extensão, confirma os comandos registados e que o servidor arranca, e envia um prompt com `gateway/muse-ember` através de um comando de teste interno.
- **Aceite quando:** `npm run test:integration` passa. O orquestrador corre-o.

### T31 Revisão final e entrega
- Um worker revisor percorre o diff desde o baseline (`f9cc8a6`) contra o `AGENTS.md` e regista os problemas em `harness/runs/T31.md`. Os problemas aceites viram tarefas de correção.
- Versão `0.3.0`, README atualizado e `npm run package`.

### Correções da revisão T31

Itens de `harness/runs/T31.md` aceites pelo orquestrador. Rejeitado: 9 (Ctrl+I já documentado no README). Adiados: 14 (multi-root: documentar limitação de root único no README, T34) e 15 (mapas da bridge, impacto baixo).

#### T32 Segurança (itens 3, 4, 11, 13, 16, 17)
- `isInsideFolders` com caminho real: resolver symlinks/junctions do alvo (ou do ancestral existente mais próximo, para ficheiros novos) e dos folders antes de comparar. Lógica pura em `src/core/paths.ts` com o resolvedor injetado; testes com symlink real em `os.tmpdir()` (em win32 usar junction).
- `insertCodeBlock`, `addSelection` e `addFile`: exigir esquema `file` e `isInsideFolders`; documentos sem título (`untitled`) permitidos só no inserir. Fora disso, erro em pt-PT.
- `opencodeChat.binaryPath` com `"scope": "machine"`.
- Comandos `_test.*` fora do bundle de produção: `define` do esbuild (`__OPENCODE_TEST__`), ligado só no build usado pela integração; a guarda da variável de ambiente fica.
- `commandPreview`: recusar correr blocos acima do limite, com mensagem que diz para copiar; sem truncar em silêncio.
- Terminal: guardar a instância criada pela extensão e reutilizar só essa (limpa em `onDidCloseTerminal`).
- Aceitação: gates, testes novos para paths e commandPreview, `npm run test:integration` passa.

#### T33 Robustez (itens 2, 5, 6, 7, 18)
- `@` com query vazia: na extensão, listar até 50 ficheiros com `vscode.workspace.findFiles` (respeitando exclusões) em vez de chamar o servidor.
- Desfazer alteração: recusar se o documento alvo estiver sujo (verificar antes e depois da confirmação modal), como no aplicar.
- `fileSnapshot`: só `FileNotFound` conta como inexistente; outros erros abortam com mensagem em pt-PT.
- `permissionReply`: validar sessão e bridge; em falha, avisar o webview para reactivar o cartão e mostrar erro. Teste do caminho de falha onde a lógica for pura.
- `gitRepositoryFor`: `repositories[0]` só quando existe exatamente um repositório; senão, erro em pt-PT.
- Aceitação: gates, testes novos, e2e `--diff` e base passam.

#### T35 Barra do compositor ao estilo Claude Code (pedido do utilizador)
- Por baixo da caixa de texto do chat, uma barra única com, da esquerda para a direita:
  - `+` (anexar ficheiro/seleção, abre o mesmo QuickPick do `@`);
  - botão `/` (abre o menu de comandos de barra);
  - tempo da sessão ativa (ex.: `57m`, desde a primeira mensagem; atualiza a cada minuto);
  - pílula de agentes: `● N agents` com o número de subagents (tool `task`, T16) a correr agora; ponto aceso quando N > 0; clique mostra a lista (título e estado) e foca o bloco do subagent;
  - pílula do modelo: nome curto do modelo ativo e, se existir, a variante/esforço em cinzento (ex.: `muse-ember  Medium`); clique abre o seletor de modelos (T26);
  - à direita, o modo de permissão (T14) com ícone e nome (`Perguntar`, `Aceitar edições`, `Plan`), clique alterna como o `Shift+Tab`;
  - botão de enviar (vira parar durante um turno).
- Substitui os controlos dispersos atuais de modo e modelo no compositor (sem duplicar); a barra de estado do VS Code (T26) fica.
- Cores só com variáveis de tema do VS Code; navegável por teclado com `aria-label` em pt-PT.
- Contagem de agentes e formatação do tempo como lógica pura em `src/core/` (ex.: `composerBar.ts`) com testes; nada de `innerHTML` com texto não escapado.
- **Aceite quando:** as gates passam, o e2e `--subagents` mostra a contagem a subir e descer (verificado pelo orquestrador) e a integração passa.

#### T34 Entrega (itens 1, 8, 10, 12, 19, 20)
- `test/unit/package.json` com `"type": "module"` se acabar com o aviso MODULE_TYPELESS sem partir nada; senão, documentar no relatório.
- `.vscodeignore`: excluir `test/**`, `harness/**`, `docs/**`, `tsconfig*.json`, `.vscode-test/**`, `src/**`, mapas e logs.
- Declarar `opencodeChat.codeAction` em `contributes.commands` (fica escondido da paleta).
- Integração com versão do VS Code fixada (`OPENCODE_INT_VSCODE`, omissão `1.150.0`).
- Versão `0.3.0`, README com secções de utilização (sessões, `/`, `@`, todos, modos de permissão com aviso da auto-aprovação em acceptEdits, checkpoints, fila, diffs, blocos de código, commit no SCM), definições e limitação de root único; CHANGELOG se existir.
- `npm run package`; colar `npx vsce ls` no relatório (só `dist/`, `media/`, `package.json`, `README.md`, licença e afins).

## Fase 5: Chat compacto e diffs ao estilo Copilot (pedido do utilizador, 2026-12-10)

O objetivo é um chat informativo mas compacto, como o do Claude Code, e as alterações de ficheiros visíveis como no GitHub Copilot. Os workers são os do Ember e o orquestrador revê cada tarefa com render do webview (mock em Edge headless a 280/420/520 px) e o e2e real.

### T36 Tools compactas ao estilo Claude Code
- Cada tool passa a ser **uma linha** sem cartão: ponto de estado (cinzento pendente, acento a pulsar a correr, verde concluído, vermelho erro, só variáveis de tema) + verbo + argumento curto. Exemplos: `● Read README.md`, `● Bash New-Item -ItemType Directory …` (primeira linha do comando, mono, com ellipsis), `● Edit src/x.ts +3 −1`, `● Skill deep-research`, `● Grep "padrão" em src/`. Sem o badge de texto "concluído".
- Abaixo da linha, só quando há resultado útil, um resumo recolhido de uma linha ao estilo `⎿ 12 linhas` / `⎿ erro: <primeira linha>`. Clique na linha (ou Enter) expande o input e o output completos; recolhido por omissão; acessível por teclado (`aria-expanded`).
- Tools de leitura seguidas (`read`, `glob`, `grep`, `list`) agrupam-se numa linha: `● Leu 3 ficheiros, pesquisou 2 padrões`, expansível para as linhas individuais.
- Tool `task`: uma linha `● Task <título> · <agente> · N tools · 12s` com spinner enquanto corre; expandida mostra as tools da filha como linhas indentadas `⎿`. O bloco "Subagente…/Estado/Tools usadas/ses_…" grande sai; o id da sessão fica só no `title` (tooltip).
- Custo: deixa de haver linha `custo $0.0000 · in … · out … · cache …` por passo. Fica **uma** linha discreta no fim de cada turno do assistente com o total do turno (`in 28,6k · out 167 · $0,00`), e o detalhe por passo no `title`.
- Lógica pura em `src/core/toolSummary.ts` (verbo e argumento curto por tool, agrupamento de leituras, formatação de tokens e duração) com testes; texto só por `textContent`.
- **Aceite quando:** gates; testes novos; render do orquestrador com o mesmo cenário do print do utilizador (skill, bash, 3 tasks a correr) a ocupar menos de metade da altura atual; e2e base e `--subagents` passam.

### T37 Diffs inline no chat ao estilo Copilot
- **Primeiro, sonda o servidor real** (script em `test/e2e/`, pasta temporária fora do git, guarda T06c): que campos trazem as parts das tools `edit`, `write`, `patch`/`apply_patch` e `multiedit` em `state.metadata` (ex.: `diff`, `filediff {file, before, after, additions, deletions}`)? Regista no relatório o formato real antes de escrever código.
- A bridge acrescenta à `UiPart` de tool um `diff?: UiFileDiff` (`file`, `patch` unificado truncado a ~20k chars, `additions`, `deletions`, `isNew`), vindo do metadata; sem metadata, cai para o `session.diff` do ficheiro (T20). Contrato em `src/bridgeTypes.ts`/`src/protocol.ts` primeiro.
- No chat, a tool de edição mostra um **bloco de diff** compacto: cabeçalho com nome do ficheiro (link), `+N −M` e botões **Ver diff** (`vscode.diff`), **Manter** e **Desfazer** (a lógica do T20: `reverseApply`, `workspace.fs`, recusa com editor sujo, nunca `session.revert`); corpo com linhas `+`/`−` coloridas pelas variáveis `--vscode-diffEditor-insertedTextBackground`/`removedTextBackground`, números de linha, contexto longo recolhido (`… 14 linhas …`) e no máximo ~30 linhas visíveis com "Mostrar tudo". Recolhido para uma linha quando o utilizador já carregou em Manter ou Desfazer.
- Por cima do compositor, uma barra recolhível ao estilo do "working set" do Copilot: `N ficheiros alterados +A −D` com **Manter tudo** / **Desfazer tudo** e a lista por ficheiro ao expandir; substitui o painel de alterações do T20 (sem duplicar).
- Parsing e layout do diff (hunks, números de linha, recolha de contexto, truncagem) em `src/core/diff.ts`/`src/core/inlineDiff.ts` com testes.
- **Aceite quando:** gates; testes novos; e2e `--diff` com o metadata real; render do orquestrador de um edit e de um ficheiro novo; git status igual depois do e2e.

### T38 Alterações no editor ao estilo Copilot
- Quando o agente altera um ficheiro aberto (ou que o utilizador abre depois), o editor mostra as linhas adicionadas/alteradas com fundo e marca na régua (`overviewRuler`), e as linhas removidas como marca na margem com o texto antigo no hover.
- CodeLens no topo do ficheiro e por bloco alterado: **Manter** | **Desfazer** | **Ver diff**, com a mesma lógica do T37 (por bloco: `reverseApply` só desse hunk). Navegar entre alterações com `Alt+F5`/`Shift+Alt+F5` não; usa comandos próprios `opencodeChat.nextChange`/`previousChange` sem atalho por omissão.
- As decorações desaparecem ao Manter/Desfazer, ao trocar de sessão ou quando o ficheiro é editado de forma a que o hunk já não bate certo.
- Cálculo das faixas de linhas por hunk em `src/core/` com testes; a parte `vscode` fica fina.
- **Aceite quando:** gates; testes novos; integração passa; o orquestrador confirma num VS Code de teste (via comando `_test` só no build de integração) que as decorações e as CodeLens aparecem depois de um edit real do Ember.

### T39 `/tools` command: list the tools the active model can use
- New slash command `/tools` (local, handled by the extension, not sent to the model) that shows which tools the current agent + model gets from the OpenCode server.
- Data: SDK v1 `client.tool.ids()` (`GET /experimental/tool/ids`) and `client.tool.list({ query: { provider, model } })` (`GET /experimental/tool`). Confirm both in `node_modules/@opencode-ai/sdk/dist/gen/sdk.gen.d.ts` and `types.gen.d.ts` first; probe the real server once with a script in `test/e2e/` (temp folder outside git, T06c guard) and record the real response shape in the report.
- Output in the chat as a compact, collapsible block (same visual language as T36): header `Tools · <model> · N`, one line per tool with the name and the first sentence of its description; full description and parameter names on expand. Also note which tools the current permission mode would auto-approve, ask, or deny (from T14 `autoReply` and the agent: `plan` cannot edit).
- Pure formatting in `src/core/toolsList.ts` with tests; contract changes in `src/protocol.ts` first; text only via `textContent`; UI strings in pt-PT.
- Acceptance: gates; new tests; e2e probe passes against the real server; orchestrator renders the block.

### T40 Release 0.4.0
- Bump `package.json` (and `package-lock.json` root entries) to `0.4.0`.
- README (pt-PT, same style as the existing sections): document T36 (compact tool lines, grouped reads, per-turn total), T39 (`/tools` and what the permission badges mean, including that OpenCode allows everything by default unless `permission` is set in `opencode.jsonc`, and that the `plan` agent denies edits), T37 (inline diffs in the chat and the "ficheiros alterados" bar), T38 (editor highlights, CodeLens Manter/Desfazer/Ver diff per file and per block, commands `opencodeChat.nextChange`/`previousChange` without default keybindings, works with and without git). Update the commands/shortcuts table.
- Add `CHANGELOG.md` (pt-PT) with 0.3.0 and 0.4.0 entries, short bullets; make sure `.vscodeignore` ships it.
- `npm run package`; paste the `vsce ls` output (use `node node_modules/@vscode/vsce/vsce ls`) in the report. Package must contain only `dist/`, `media/`, `package.json`, `README.md`, `CHANGELOG.md`.
- Acceptance: gates; package built as `opencode-chat-0.4.0.vsix`; orchestrator runs the integration test.

### T41 Effort button (reasoning variant) in the composer bar
Facts checked by the orchestrator on the real OpenCode 1.19.6 server (2026-12-10):
- `POST /session/{sessionID}/message` accepts a top-level `variant: string` (OpenAPI at `GET /doc`). The SDK v1 `SessionPromptData` type does not declare it: pass it through the v1 client with a narrow, documented cast; do not switch to SDK v2.
- `config.providers` returns, per model, `variants: { [name]: { ...providerOptions } }`, e.g. `opencode-go/step-5` -> `low, medium, high, xhigh, max`; `hy4-flash` -> `none, high`; `muse-ember-1.1-free` -> `minimal … max`. Models without a `variants` key have no effort choice. The `gateway/*` models currently declare none (the orchestrator adds them to the user config separately).
- Through the LiteLLM proxy, `reasoning_effort` reaches the Meta API for `muse-ember` (an invalid value is rejected upstream with the allowed list `none, minimal, low, medium, high, xhigh, max`).
Do:
- Composer bar (T35): an **effort pill** right after the model pill, showing the current variant (e.g. `⚡ high`) or `Padrão` when none is selected. Click (or Enter) opens a small menu with `Padrão` + the active model's variant names in server order; selecting one applies it to the next prompts. Hidden when the active model has no variants. Replace the grey variant text currently shown inside the model pill (T35 `variant` from `options`) so effort is shown in one place only.
- Keyboard: a command `opencodeChat.cycleEffort` (no default keybinding; document it in the README).
- Persist the choice per model ID in `workspaceState` (not a security setting). On model change, restore that model's saved variant if it is still offered, else `Padrão`.
- Send `variant` in `session.prompt` only when a variant is selected; also for queued messages (T18) and slash/command sends that create a prompt. Subagent/task calls are server-side: out of scope.
- `/effort` slash command (local): `/effort` alone shows the options, `/effort high` sets it, `/effort default` clears it.
- Show the variant used on the per-turn total line (T36), e.g. `in 35k · out 167 · $0,00 · high`, when known.
- Pure logic in `src/core/effort.ts` (variant list from `config.providers` raw data, validation, cycling, restore-on-model-change, label) with tests; contract changes in `src/protocol.ts` first; UI strings pt-PT; text only via `textContent`.
- e2e: new `--effort` scenario against the real server: read `config.providers`, send a prompt with a valid variant to a model that has variants (use an `opencode-go` model only if no `gateway/*` model has variants, and keep it to one tiny prompt), assert the request is accepted and record what the stored user/assistant message info says about the variant (if anything); send an invalid variant and record the server behaviour.
- Acceptance: gates; new tests; e2e `--effort` passes; orchestrator renders the pill/menu at 280/420/520 px.

### T42 Chat in an editor tab (like Claude Code)
- Today the chat is a sidebar `WebviewView` (`ChatViewProvider`). Add the option to open the same chat as an **editor tab** (`vscode.window.createWebviewPanel`), like Claude Code's editor-title button.
- Entry points: command `opencodeChat.openInEditor` ("OpenCode: Abrir chat num separador"), an icon button in `menus.editor/title` (navigation group, product icon via `media/` SVG or a codicon, always visible but only when a text editor or our panel is active is fine), and a button in the sidebar view title (`menus.view/title`) that moves the current conversation to a tab.
- Each tab is an independent chat: its own session (new session by default; when opened from the sidebar button, it continues the sidebar's current session and the sidebar starts a new one), its own composer state, queue, permission prompts and working set. Several tabs may be open at once. The sidebar keeps working as today.
- Refactor, do not duplicate: extract the per-conversation controller from `ChatViewProvider` (session ID, bridge subscriptions filtered by session, message routing, queue, permissions, working set, editor decorations ownership) so that a sidebar view and N panels each own one controller sharing the single server/bridge. Event routing must stay per session: an event for session A must never render in tab B. Contracts in `src/protocol.ts` unchanged where possible.
- Panel details: title `OpenCode: <session title>` (updates when the server renames the session), icon, `retainContextWhenHidden: true`, same CSP/nonce/local resource roots as the view, `ViewColumn.Beside` when opened from an editor (or the active column when none), and a `WebviewPanelSerializer` (`onWebviewPanel:opencodeChat.panel` activation) so open tabs survive a window reload and reconnect to their session.
- Closing a tab disposes its controller (subscriptions and timers; pending permissions are left untouched on the server, not auto-rejected, and reappear if the session is reopened; document this).
- Tests: pure routing/ownership logic in `src/core/` (e.g. `conversations.ts`: which controller owns which session, moving a session from sidebar to tab, no double ownership) with unit tests. Integration test (`--test-commands` build): open a tab via the command, send a tiny prompt in the tab and one in the sidebar, assert each answer lands only in its own conversation (expose a `_test` command that returns per-controller rendered message IDs).
- Acceptance: gates; new tests; integration passes; orchestrator renders a panel and the sidebar side by side.

### T43 Release 0.5.0
- Bump `package.json` and the root entries of `package-lock.json` to `0.5.0`.
- README (pt-PT, same style): document T41 (effort pill, menu order, `/effort`, `opencodeChat.cycleEffort` without default keybinding, choice saved per model, variant on the turn total; models without `variants` hide the pill; how to declare `variants` for custom providers in `opencode.jsonc`, with a short example using `reasoningEffort`) and T42 (open the chat in an editor tab: editor-title button, command, sidebar "move to tab" button; each tab is an independent conversation; tabs survive a window reload; closing a tab leaves pending permissions on the server). Update the commands table.
- `CHANGELOG.md`: add a `0.5.0` entry (short pt-PT bullets).
- `npm run package`; paste `node node_modules/@vscode/vsce/vsce ls` in the report. Package must contain only `dist/`, `media/`, `package.json`, `README.md`, `CHANGELOG.md`.
- Acceptance: gates; `opencode-chat-0.5.0.vsix` built; orchestrator runs the integration test.

## Fase 6: ver os agentes (pedido do utilizador, 2026-12-10)

### T44 "Agentes" button: open the agent-traces page in a VS Code tab
- Depends on `agent-traces` T07 (server, live mode, `scripts/start.ps1`, URL `?dir=&session=`). Repo: `C:\Users\example\agent-traces`, server on `127.0.0.1:4310`.
- New command `opencodeChat.showAgents` ("OpenCode: Ver agentes") and a button **Agentes** in the chat header (sidebar and editor tabs), next to Sessões/Nova.
- Behaviour: check `GET http://127.0.0.1:<port>/api/projects` (setting `opencodeChat.tracesPort`, default 4310). If it does not answer, start the server hidden (setting `opencodeChat.tracesPath`, default the repo above: `node src/server/main.ts --dir <workspace> --port <port>`, after `npm run build` only if `public/app.js` is missing), wait up to 30 s, and stop it when the extension deactivates (only if the extension started it).
- Open `http://127.0.0.1:<port>/?dir=<workspace>&session=<active session>` in the VS Code **Simple Browser** (`simpleBrowser.show`), beside the chat. Always 127.0.0.1; resolve with `vscode.env.asExternalUri` for remote setups.
- In the subagents pill list (T35), each subagent gets a secondary action "Ver no trace" that opens the same page with `&session=<child session id>`.
- URL building and argument parsing in `src/core/agentsView.ts` with unit tests (encoding of Windows paths, missing session, custom port).
- Errors in pt-PT: server folder missing, `node` missing, timeout. No new runtime dependencies.
- Acceptance: gates; orchestrator checks the button opens the page with the active session selected.

### T45 Project graph (graphify): code map for the agent in large projects
- Context (verified by the orchestrator on 2026-12-10): graphify **0.9.129** (PyPI `graphifyy`, repo `Graphify-Labs/graphify`, Apache-2.0) is installed in its own venv: `C:\Users\example\.graphify\venv\Scripts\graphify.exe` and `graphify-mcp.exe`. `graphify extract . --code-only` (with env `GRAPHIFY_BACKEND=none`) builds `graphify-out/graph.json` from tree-sitter ASTs, locally, no LLM, ~6 s for 28 files; `graphify cluster-only .` writes `graphify-out/GRAPH_REPORT.md`; `graphify update .` re-extracts only changed files. Native commands write warnings to stderr: judge by exit code only. `graphify-mcp.exe <path>/graph.json` is a stdio MCP server with 13 tools (~9k chars of schema): `query_graph, affected, get_node, get_section, get_neighbors, get_community, god_nodes, graph_stats, shortest_path, import_cycles, list_prs, get_pr_impact, triage_prs`.
- Settings: `opencodeChat.graph.enabled` (default true), `opencodeChat.graph.graphifyPath` (default the venv path above; empty = look up `graphify` on PATH).
- When the extension starts `opencode serve` for a workspace that has `graphify-out/graph.json`, add a local MCP server `graphify` to the config it already passes (`OPENCODE_CONFIG_CONTENT` or equivalent; check how the extension builds it today): command `[graphify-mcp, <abs path to graph.json>]`, enabled. Disable the PR tools (`list_prs`, `get_pr_impact`, `triage_prs`) through OpenCode's `tools` config. Check the exact MCP and tool-name format against OpenCode **1.19.6** (source in node_modules or `opencode` docs bundled with the CLI); do not guess. No graph: no MCP (projects without a graph pay nothing).
- Command `opencodeChat.buildGraph` ("OpenCode: Gerar grafo do projeto"): runs `graphify extract <ws> --code-only` then `graphify cluster-only <ws>` with `GRAPHIFY_BACKEND=none`, in a progress notification, then restarts the server so the MCP is picked up. If `graphify-out/` is not in `.gitignore`, offer (pt-PT prompt) to add it.
- A pill in the composer bar: "Grafo: há 2 h" / "Grafo: desatualizado" (graph commit from `GRAPH_REPORT.md` "Built from commit" or file mtime vs `git rev-parse HEAD`), "Grafo: não gerado" with click to build. Click on a stale graph runs `graphify update <ws>`.
- Pure logic (parse commit from the report, staleness, MCP config fragment, command args) in `src/core/graph.ts` with unit tests (Windows paths with spaces, missing report, no git).
- Errors in pt-PT: graphify not found (show the expected path), extraction failed (exit code + last stderr line). No new runtime dependencies. Never send code to an LLM: code-only mode always.
- Acceptance: gates; orchestrator builds a graph for `agent-traces` through the command and checks the chat agent can call `graphify_query_graph`.

### P02 Prepare the public version (privacy audit + fixes + rewrite map)
This repo will be published on GitHub under MIT.
- **Audit** every tracked file (`git ls-files`) and **every commit** (`git log -p --all`) for personal or machine-specific data: user names, e-mails, absolute paths (`C:\Users\...`), session/message/part/call ids taken from real runs, real prompts or outputs in tests and fixtures, private repo names (the former local proxy repo names), proxy alias names, key-like strings (report the location only, never print a value).
- **Fix the working tree:** replace real ids 1:1 with fake ids of the same shape, consistently in fixtures and every test that uses them; user paths become `C:\work\demo` / `C:\Users\example\...`; private setup in README/docs becomes generic ("a local OpenAI-compatible proxy"); e2e and integration tests read provider/model from env vars with a clear pt-PT error when missing. `harness/` stays as is (it will be dropped from history). Tests keep the same assertions.
- **CHANGELOG.md**: keep the existing file; make sure the top entry has no personal data.
- **Rewrite map:** write `harness/runs/P02-replace.txt` in `git filter-repo --replace-text` format (`literal:OLD==>NEW`, `regex:...==>...`) covering every personal string in **any** commit, with the same fake values used in the tree. List in the report any other path that must be dropped from history besides `harness/`.
- Do not commit. Report in `harness/runs/P02.md` grouped: fixed / must still be done by the history rewrite / fine.
- **Accepted when:** gates pass; a case-insensitive grep for the owner's first name over tracked files outside `harness/` returns nothing.

### P03 Public commit messages (read-only except one JSON file)
- Input: `harness/runs/first-parent.txt` (`<short sha>|<subject>`, oldest first, the first-parent history of `main`).
- Output: `harness/runs/P03-plan.json`: `{"commits": [["<short sha>", "<message or skip>"], ...]}` with **every** sha from the input, same order.
- Each kept message: English Conventional Commits subject (`type(scope): imperative summary`, max 72 chars, no trailing period, no task ids like T12 in the subject). Use `git show --stat <sha>` to see what changed and pick the type: `feat`, `fix`, `test`, `docs`, `chore`, `refactor`, `build`. Scope from the area changed (`chat`, `permissions`, `sessions`, `composer`, `editor`, `scm`, `e2e`, `harness`, `release`...). Add a short body (wrapped at 72) only when the why is not obvious.
- Mark as `"skip"` commits that only update progress files or fix a typo in the plan; their changes fold into the next kept commit. Plan commits that add a new phase or task may stay as `docs(plan): ...`. The **last** commit must be kept.
- No personal data in messages (no user names, paths, private repo names, model or proxy alias names).
- Do not change any other file. **Accepted when:** the JSON parses and covers every input sha exactly once.

## Fase 7: Claude Code + Copilot feature merge (user request, 2026-12-11)

Goal: the chat offers the union of the Claude Code and GitHub Copilot Chat features. Source of truth for the gap list: `harness/runs/R01.md` (gap numbers G1–G26 below refer to its table). Where both products have the feature with different shapes, take the union of behaviours (e.g. Copilot's Queue/Steer/Stop-and-send plus Claude Code's deliver-after-tool-calls). Rules for every task: UI text pt-PT, code/comments/tests in English for new files (existing files keep their language), pure logic in `src/core/` with `node --test` unit tests, no new runtime dependencies, text-only rendering (no `innerHTML` with server or user text), real-server probes only in a temp folder outside git.

Status (2026-12-12): T47–T58 merged, reviewed and installed. T59–T72 are split into four parallel tracks (A: T59, T63, T64, T67; B: T60, T61, T69; C: T62, T65, T72; D: T66, T70, T68, T71).

Waves (each wave is planned in detail before it is dispatched):
- Wave 1 (backend ready, small): T47 fork + rename (G7), T48 `!` shell mode (G5), T49 find in conversation + prompt navigation (G9), T50 response copy/export/bookmarks (G22).
- Wave 2: T51 image attachments (G4), T52 custom primary agents picker + `/agents` (G2), T53 MCP management panel `/mcp` (G1), T54 edit a previous request and resend (G8).
- Wave 3: T55 mid-turn steering / send-now / queue reorder (G6), T56 plan review document (G3), T57 session organization: archive, pin, search, no silent deletion (G11), T58 richer context mentions: folders, symbols, terminal, problems, URLs (G14), T59 side questions `/btw` (G17), T60 inline chat parity: streaming diff at cursor, terminal inline chat, Quick Chat (G19).
- Wave 4 (large): T61 inline ghost-text completions + next-edit suggestions (G10), T62 lifecycle hooks (G15), T63 background tasks + per-subagent stop `/tasks` (G16), T64 checkpoint variants: code-only, conversation-only, summarize from here (G13), T65 auto mode + permission rules editor (G12), T66 memory viewer + path-scoped rules (G18), T67 worktree-isolated sessions (G20), T68 browser agent + browser-to-chat context (G21), T69 multi-diff Changes view extras (G23), T70 output styles + custom status line (G24), T71 voice dictation (G25), T72 plugin management (G26).

### T47 Fork and rename sessions (G7)
- Backend (verified in SDK v1 `sdk.gen.d.ts`): `session.fork({path:{id}, body:{messageID?}})` returns the new `Session`; `session.update({path:{id}, body:{title}})`. First probe the real 1.19.6 server in a temp folder: does `fork` with `messageID` copy messages before that message (exclusive) or up to it (inclusive)? Record the answer in the report and in a code comment.
- Bridge: `forkSession(sessionID, messageID?) => Promise<string>` (new session id) and `renameSession(sessionID, title) => Promise<void>` in `IOpencodeBridge` (`src/bridgeTypes.ts`) and `src/opencodeClient.ts`.
- Slash: `/fork [title]` forks the whole current session and switches the conversation to the fork (same controller), optional title applied with `renameSession`. `/rename <title>` renames the current session; `/rename` without text opens an InputBox prefilled with the current title. Parsing in `src/core/slash.ts` with tests; add both to `BUILTIN_SLASH_COMMANDS` (pt-PT descriptions "Ramificar a sessão", "Mudar o nome da sessão").
- Per user message: a "Ramificar aqui" button next to "Voltar a este ponto" (`media/chat.js` ~2416) forks at that message without touching the original session. Guard with the same server-id rule used by the revert button (`src/core/slash.ts` ~210 / `src/core/checkpoints.ts`). After forking, offer (pt-PT notification) "Abrir num separador" (new editor-tab conversation via the T42 plumbing in `src/chatPanels.ts`) or "Mudar para aqui" (switch the current conversation).
- Sessions QuickPick (`showSessions`, `src/conversation.ts` ~939): add a rename item button (pencil) next to delete.
- The fork title defaults to `<original title> (ramo)`. Pure title logic in `src/core/sessions.ts` with tests.
- Acceptance: gates; unit tests for parsing and titles; report states the probe result.

### T48 `!` shell mode in the composer (G5)
- Backend: `session.shell({path:{id}, body:{agent, model?, command}})` (SDK v1). Probe in a temp folder first: what parts/events does it produce (a user message + a tool part with output?), does it work while the session is busy, and does the agent see the output on the next turn? Record the answers in the report.
- Composer (`media/chat.js` `send()` ~1771 and the input keydown ~2007): typing `!` as the first character of an empty composer enters shell mode (Claude Code behaviour): a visible mode chip "Shell" and a monospace input; Backspace on an empty input or Esc leaves the mode. A text starting with `!` sent in normal mode is also treated as a shell command (Copilot behaviour). Slash and `@` menus are disabled in shell mode.
- New FromWebview message `{type:"shell", command}`; the extension calls a new bridge method `runShell(sessionID, command, agent, model?)`. Shell commands are not queued behind a busy turn when the server accepts them mid-turn (per the probe); otherwise they join the queue like a prompt.
- Rendering: the resulting parts flow through the existing event pipeline; make sure the bash tool row shows the command and the output (reuse the bash summary in `src/core/toolSummary.ts` and its copy in `media/chat.js`).
- Pure detection/normalisation (`parseShellInput`: trims the leading `!`, rejects empty commands, max length) in `src/core/shell.ts` with tests.
- No permission prompt: the user typed the command (same as both reference products). Never run it through the extension host; only through `session.shell`.
- Acceptance: gates; unit tests; report states the probe results.

### T49 Find in conversation and prompt/code-block navigation (G9)
- A find bar inside the chat webview: Ctrl+F (Cmd+F on macOS) while focus is in the webview opens it; Enter/Shift+Enter or F3/Shift+F3 next/previous; Esc closes; toggles for case-sensitive, whole word and regex (invalid regex shows a pt-PT hint, never throws). Counter "3 de 12".
- Matches cover user messages, assistant text, tool rows and their collapsed details: a match inside a collapsed `<details>`/tool row expands it. Highlight with `<mark>`-like spans built with DOM APIs (split text nodes), never `innerHTML`. Clear highlights on close and when the transcript is re-rendered.
- Navigation commands (also with keybindings scoped to the chat views, `when` clause on the webview focus): `opencodeChat.previousPrompt` / `nextPrompt` (Ctrl+Alt+Up/Down) jump between user messages; `opencodeChat.previousCodeBlock` / `nextCodeBlock` jump between code blocks. Implement as messages from the extension to the webview.
- Pure matching (`findMatches(texts, query, {caseSensitive, wholeWord, regex})` returning `{index, start, end}` ranges, plus next/previous index wrap) in `src/core/find.ts` with tests (accents, regex special chars, empty query, invalid regex). The webview keeps its own copy of the small matcher (as it does for tool labels); keep them consistent and say so in a comment.
- Acceptance: gates; unit tests; works in both the sidebar and the editor-tab chat.

### T50 Response actions: copy, export, bookmarks (G22)
- Each assistant turn gets a hover toolbar: "Copiar" (copies the turn as Markdown: text parts verbatim, tool rows as one line each `> tool: summary`), "Marcar" (bookmark toggle). Each user message gets "Copiar".
- `/copy` copies the last assistant turn; `/export` asks (QuickPick) "Markdown (ficheiro)" / "JSON (ficheiro)" / "Copiar Markdown" and writes the whole conversation with `vscode.workspace.fs` to a file chosen with `showSaveDialog` (default name `<session title>.md`). The JSON form is the list of messages with their parts as the server returns them (`session.messages`).
- Bookmarks: stored per session in `workspaceState` (`{sessionID, messageID, excerpt, createdAt}`); `/bookmarks` lists them in a QuickPick and scrolls the chat to the chosen message (loading the session first if needed). Bookmarked turns show a small marker.
- Timestamps: hovering a message shows its local time (title attribute), from the message `time.created`.
- Pure Markdown/JSON serialisation and bookmark list operations in `src/core/export.ts` with tests (code fences inside text, tool rows, empty turns, unicode titles in file names, Windows-invalid file name chars).
- Acceptance: gates; unit tests.

### T51 Image attachments: paste, drop, attach (G4)
- Webview (`media/chat.js`): paste of image data in the composer, drag-and-drop of image files onto the chat, and a "+" button "Anexar imagem" (the extension opens `showOpenDialog` filtered to png/jpg/jpeg/gif/webp). Each image becomes a chip with a small thumbnail (`<img>` with a `data:` URL built by the webview from the blob, CSP must allow `img-src data:`) and a remove button. Max 5 images per prompt, max 5 MB each (pt-PT error otherwise).
- Protocol: images travel webview to extension as base64 inside the `send` message (new optional `images: {mime, filename, dataBase64}[]`), and the attach button flow sends them back to the webview as chips. The extension converts each to a `PromptPart` file part `{type:"file", mime, filename, url:"data:<mime>;base64,..."}` (`src/bridgeTypes.ts` ~34) after the text part.
- Model check: if the active model's catalog entry (from `config.providers`, `modalities.input`) is known and lacks `image`, show a pt-PT warning on the chip row ("Este modelo pode não ler imagens") but still allow sending. Unknown modality: no warning.
- User bubbles show the sent images as thumbnails; history reload shows them from the file parts of the user message.
- Also accept a screenshot of the editor? No: out of scope.
- Pure validation (mime allow-list, size, count, filename sanitisation, data-URL build/parse) in `src/core/attachments.ts` with tests. Probe once in a temp folder that a file part with a data URL reaches a vision model through the gateway provider; record the result.
- Acceptance: gates; unit tests; probe result in the report.

### T52 Custom primary agents picker and `/agents` (G2)
- Backend: `client.app.agents()` returns the configured agents (`Agent` type: name, description, mode `primary|subagent|all`, model, permission, tools, builtIn?). Widen `AgentName` (`src/protocol.ts:7`) from `"build" | "plan"` to `string`, keeping `"build"` and `"plan"` as named constants; fix every place that relies on the union (`src/core/permissions.ts` ~156, `src/core/codeActions.ts` ~277, `src/core/inlineChat.ts`, `src/conversation.ts` default agent).
- Composer bar: an agent pill next to the mode pill showing the active primary agent; its popover lists agents with mode `primary` or `all` that are not hidden/disabled, with description. Plan mode (Shift+Tab cycle) stays a shortcut onto `plan`; picking another agent leaves Plan mode. The choice persists per conversation (`workspaceState`, keyed like the other per-conversation state) and survives reload. `opencodeChat.defaultAgent` becomes a free string (enum removed, description lists build/plan as examples).
- `/agents` prints a collapsible block (same style as `/tools`) listing every agent: name, mode, model (or "modelo da conversa"), description, and a permission summary reusing `src/core/toolsList.ts` logic. Add a "Criar agente…" action that opens (creating if absent) `.opencode/agent/<name>.md` with a frontmatter template (description, mode: primary, model, tools) after asking the name in an InputBox; reload the agent list when such a file is saved (the server picks the file up on restart: offer "Reiniciar servidor").
- Subagents: the question-tool deny (`withSubagentQuestionDeny`, `src/core/questions.ts`) must apply to every agent whose mode is `subagent`, not only `general`/`explore`. Since the list is only known after the server starts, keep the static list for the startup config and also deny `question` for any agent defined in the project's `.opencode/agent/*.md` with `mode: subagent` (parse the frontmatter, pure helper with tests).
- Pure mapping (`Agent` list to picker options, filtering, sort: build, plan, then alphabetical) in `src/core/agents.ts` with tests.
- Acceptance: gates; unit tests; probe in a temp folder with a custom agent file that `app.agents()` returns it and a prompt with `agent: "<custom>"` uses it.

### T53 MCP management panel `/mcp` (G1)
- Backend (SDK v1 `Mcp` class): `mcp.status()`, `mcp.add({body:{name, config}})`, `mcp.connect({path:{name}})`, and check in `sdk.gen.d.ts` which of `disconnect` and `auth.*` exist in 1.19.6; use only what exists, and record it in the report. Probe all of them in a temp folder first.
- `/mcp` and a command `opencodeChat.manageMcp` ("OpenCode: Gerir servidores MCP") open a QuickPick listing servers with status (pt-PT labels: ligado, falhou, desativado, precisa de autenticação) and the error text when failed. Item buttons: Ligar / Desligar / Autenticar (only when the status needs auth and the endpoint exists) / Ver ferramentas (lists that server's tools via the existing `/tools` data filtered by the `<server>_` prefix).
- "Adicionar servidor…": a short wizard (InputBox/QuickPick): name, type local (command line, split into argv with a pure helper that respects quotes) or remote (URL, optional header name + value; header values are secrets: never log them, never echo them back in the UI). Choose where to save: "Só nesta sessão do servidor" (calls `mcp.add`) or "No projeto" (writes the `mcp` key of the project `opencode.json` preserving other keys and formatting as much as possible, then offers restart). Never write the global config.
- The graphify MCP injected by T45 shows as "gerido pela extensão" and cannot be removed from this UI.
- The composer bar gets a small MCP pill only when at least one server is failed or needs auth ("MCP: 1 com erro"), click opens the panel.
- Pure helpers (status mapping, argv split, config merge, name validation `^[a-zA-Z0-9_-]+$`) in `src/core/mcp.ts` with tests.
- Acceptance: gates; unit tests; probe results in the report.

### T54 Edit a previous request and resend (G8)
- Each user bubble that passes the same guard as "Voltar a este ponto" (server message id known, not a slash/queued bubble) gets "Editar". It turns the bubble into an inline textarea prefilled with the original text (and its context chips, read-only), with "Reenviar" (Ctrl+Enter) and "Cancelar" (Esc).
- Reenviar: confirm with the T17 modal wording adapted ("As alterações a ficheiros feitas a partir deste pedido vão ser desfeitas"), then `revertSession(sid, messageID)` and immediately send the edited text with the same model/agent/effort as the conversation now has, reusing the existing send path (so queueing, chips and checkpoints keep working). If the revert fails, nothing is sent and a pt-PT error is shown.
- The edit reuses the original images (T51) only if T51 is merged; otherwise text and chips only.
- Busy session: "Editar" is disabled while a turn runs (tooltip "Espera que o agente termine ou pára-o (Esc)").
- Pure guard and payload building in `src/core/checkpoints.ts` (extend) with tests.
- Acceptance: gates; unit tests; an integration-free manual flow described in the report.

### T55 Mid-turn steering, send-now and queue reorder (G6)
- Probe first (temp folder, real 1.19.6 server) and record in the report: (a) `prompt_async` while the session is busy: rejected, queued by the server, or injected after the current tool call? (b) `abort` then prompt: is the partial assistant message kept and does the next turn see it? Implement only the semantics the probe confirms.
- The send button becomes a split button while the agent is busy (Copilot): "Pôr na fila" (default, today's behaviour), "Orientar" (steer: deliver the message as soon as the current tool call ends, Claude Code style; if the server cannot inject mid-turn, implement it as abort-after-current-tool + send), "Parar e enviar" (abort now, then send). Keyboard: Enter = queue, Ctrl+Enter = steer, Ctrl+Shift+Enter = stop and send; show the hints in the menu.
- Queue (`src/core/queue.ts`, T18): drag-and-drop reorder of queued items, "Enviar agora" per item (steer with that item), "Editar" per item (moves its text back to the composer and removes it from the queue).
- Pure ordering/steer state machine in `src/core/queue.ts` with tests.
- Acceptance: gates; unit tests; probe results.

### T56 Plan review document (G3)
- When a turn finishes in Plan mode (agent `plan`) with non-empty text, the last assistant message shows a review bar: "Abrir plano", "Implementar", "Rejeitar".
- "Abrir plano" opens the plan as an editable Markdown document (untitled `plan-<short session id>.md`, language markdown) beside the chat. The user can edit it and add comments as lines starting with `> ` or `<!-- -->` blocks. The webview review bar then also shows "Enviar feedback".
- "Implementar": leaves Plan mode (agent back to the previous primary agent, mode back to the previous permission mode) and sends a prompt "Implementa o plano seguinte." followed by the current document text (edited or original). "Enviar feedback": stays in Plan mode and sends the diff between the original plan and the edited document plus the comments, asking for a revised plan. "Rejeitar": stays in Plan mode, closes the review bar.
- Copilot parity: a "Rever plano" item also appears in the slash menu while in Plan mode.
- Pure helpers (extract plan text from the assistant parts, build the implement/feedback prompts, line diff summary reusing `src/core/diff.ts`) in `src/core/planReview.ts` with tests.
- Acceptance: gates; unit tests.

### T57 Session organization: archive, pin, search, no silent deletion (G11)
- Client-side metadata in `workspaceState` keyed by session id: `{archived?, pinned?, group?}`; pure merge with `session.list` in `src/core/sessionOrganize.ts`.
- Sessions QuickPick: search by title (built-in filter), separators "Fixadas", "Recentes", "Arquivadas" (collapsed into a "Mostrar arquivadas (N)" item), item buttons: fixar/desafixar, arquivar/desarquivar, mudar o nome (T47), apagar. Pinned first.
- Retention (`opencodeChat.maxSessions`, today deletes old sessions silently): new setting `opencodeChat.sessionRetention` with `"archive"` (default: beyond the cap, sessions are archived client-side, never deleted) or `"delete"` (today's behaviour). Pinned and open sessions are never pruned. Keep the existing invariants and tests of the prune code (`src/conversation.ts` ~4567–4620).
- Auto-archive: sessions without activity for `opencodeChat.autoArchiveDays` (default 0 = off).
- Acceptance: gates; unit tests covering merge, sort, retention and the pinned/open invariants.

### T58 Richer context mentions (G14)
- The `@` menu (`src/core/mentions.ts`) gains categories after files: folders (attach as a file part list of the folder's files, capped at 50 files and 200 KB total, pt-PT warning when capped), symbols (`find.symbols` from the SDK, shows kind + container + file), `@terminal` (last 200 lines of the active terminal's recent output via the shell-integration API when available; otherwise the current selection in the terminal; pt-PT hint when neither exists), `@problemas` (diagnostics of the active file, or of the workspace with `@problemas:todos`, capped at 100 entries), `@url:<https URL>` (text part with the URL and an instruction to fetch it; never fetched by the extension).
- Each attachment shows as a chip like file chips with a category icon; chip removal works the same.
- Pure parsing of the new mention forms, caps and serialisation of each attachment kind in `src/core/mentions.ts` with tests.
- Acceptance: gates; unit tests.

### T59 Side questions `/btw` (G17)
- `/btw <question>` asks a side question without adding to the main session: the extension forks the current session (T47 `forkSession`) at the current tip, sends the question to the fork with the same model and agent `plan` (read-only), and shows the answer in a dismissible side card above the composer (markdown rendering as for assistant text). The fork is deleted when the card is dismissed. While the side answer streams, the main session is not blocked.
- Copilot "quote" parity: selecting text inside an assistant message shows a small "Perguntar sobre isto" button; it pre-fills the composer with `/btw ` and the quoted text as a `> ` block.
- Pure helpers in `src/core/sideQuestions.ts` (prompt building, quote formatting) with tests.
- Depends on T47. Acceptance: gates; unit tests.

### T60 Inline chat parity (G19)
- In-editor inline chat (`Ctrl+I`, T22): instead of the InputBox flow, show a streaming preview: apply the agent's edit as the server reports it and show the existing T38 editor decorations with Keep/Undo at the cursor area as soon as the first edit lands, so the user does not have to open the diff afterwards. Keep the InputBox for the prompt itself.
- Terminal inline chat: command `opencodeChat.terminalAsk` (keybinding Ctrl+I when `terminalFocus`): InputBox for a natural-language request, the agent `plan` answers with one shell command (prompt built by a pure helper asking for a single fenced command), and a QuickPick offers "Inserir no terminal" (sendText without newline) / "Executar" (with newline, confirmation in pt-PT) / "Copiar".
- Quick Chat: command `opencodeChat.quickChat` (Ctrl+Shift+Alt+L) opens a lightweight ephemeral chat in a new editor-tab conversation that is closed and its session deleted when the tab closes, unless the user clicks "Manter".
- Pure helpers (extract a single command from a fenced reply, prompt building) in `src/core/inlineChat.ts` with tests.
- Acceptance: gates; unit tests.

### T61 Inline ghost-text completions and next-edit suggestions (G10)
- OpenCode has no completion endpoint, so completions call an OpenAI-compatible endpoint directly. Settings: `opencodeChat.completions.enabled` (default false), `.baseURL` (default empty: then the `baseURL` of the provider of the chat's active model from the server config, if any), `.model` (a fast model id), `.debounceMs` (default 250), `.maxTokens` (default 128). The API key is stored with `context.secrets` through a command "OpenCode: Definir chave das sugestões"; never read any key file, never log the key.
- `InlineCompletionItemProvider` for all languages (exclude `plaintext`, `markdown` unless `.markdown` setting is on): prefix/suffix window (2,000 chars each, plus the open neighbour files' first 50 lines as context), FIM-style prompt through `/v1/chat/completions` with a strict system prompt that returns only the insertion. Tab accepts, Ctrl+Right accepts the next word (VS Code partial-accept commands), cancel on new keystroke (AbortController), in-memory LRU cache keyed by prefix hash.
- Next-edit suggestions: after an accepted completion or a user edit, ask the same model (separate call, debounced 800 ms) for the next likely edit within ±30 lines, returned as a strict JSON `{line, oldText, newText}`; show it as a gutter arrow decoration plus a ghost diff, Tab jumps to it, Tab again applies, Esc dismisses. Off by default (`.nextEdit` setting).
- Status bar toggle "Sugestões: ligadas/desligadas" and a per-language disable.
- Pure helpers (prompt building, window clipping, response cleaning: strip fences, cut overlap with the suffix, JSON parse of next-edit) in `src/core/completions.ts` with tests. Network calls only from the extension host.
- Acceptance: gates; unit tests; manual probe against the local gateway with a fast model, result in the report.

### T62 Lifecycle hooks (G15)
- Config: `.opencode/chat-hooks.json` in the workspace (only honoured in a trusted workspace) with Claude-Code-shaped entries: `{ "PreToolUse": [{ "matcher": "bash|edit", "command": "..." }], "PostToolUse": [...], "UserPromptSubmit": [...], "Stop": [...], "SessionStart": [...] }`.
- Semantics: commands run in the workspace root with a JSON payload on stdin (session id, tool, input, output when available) and a 30 s timeout. PreToolUse runs when the server asks a permission for a matching tool: exit 0 with stdout `{"decision":"allow"|"deny","reason"}` answers the permission card automatically (deny shows the reason); other exits leave the normal card. Tools that need no permission cannot be blocked: document this limit in the README. PostToolUse runs after a matching tool part completes (e.g. formatters); non-zero exit shows a pt-PT warning row in the chat with the last stderr line. UserPromptSubmit can block (exit 2: show stderr, do not send) or add context (stdout text appended as a text part). Stop runs when the session goes idle; exit 2 sends its stderr back to the agent as a new prompt (max 3 times in a row). SessionStart stdout is added as context to the first prompt.
- `/hooks` lists configured hooks and their last result; "Abrir configuração" creates the file from a commented template.
- Pure helpers (config parse/validate with pt-PT errors, matcher, decision parse) in `src/core/hooks.ts` with tests.
- Acceptance: gates; unit tests.

### T63 Background tasks and subagent control `/tasks` (G16)
- `/tasks` (and a pill "2 tarefas" in the composer bar when any run) lists running subagents (child sessions from T16) and running bash tools, with elapsed time. Each item: "Parar" (subagent: `session.abort` on the child session id; probe first that aborting a child does not abort the parent, record it), "Ver" (scroll to its block or open its agent-traces page).
- Per-subagent stop button on the `task` block header in the chat.
- Background conversations: when a conversation that is not visible finishes a turn, show a pt-PT notification "Concluído: <title>" with "Abrir" (respects `opencodeChat.notifyOnFinish`, default true). Esc in the composer stops only the main turn.
- Pure task list derivation in `src/core/tasks.ts` with tests.
- Acceptance: gates; unit tests; probe result.

### T64 Checkpoint variants (G13)
- The "Voltar a este ponto" button opens a small menu (Claude Code rewind): "Código e conversa" (today's `session.revert`), "Só a conversa" (fork at that message with T47 and switch to the fork; files untouched), "Só o código" (undo, through the T37/T38 Undo machinery, every file change made by tool parts after that message, keeping the conversation; pt-PT confirmation listing the files), "Resumir a partir daqui" (fork at that message, then `session.summarize` on the fork and switch to it).
- Pure helpers (collect file changes after a message id from the part list, menu model) in `src/core/checkpoints.ts` with tests.
- Depends on T47. Acceptance: gates; unit tests.

### T65 Auto mode and permission rules editor (G12)
- New permission mode "Automático" in the mode cycle (after "Aceitar edições"): every permission request is judged by a classifier instead of asking: a separate server session with a small model (setting `opencodeChat.autoMode.model`, default the conversation model) and agent `plan` gets a strict prompt with the request (tool, pattern, command, cwd, recent user messages) and must answer JSON `{"decision":"allow"|"ask","reason"}`. `ask` falls back to the normal card; an unparsable answer is `ask`. Never auto-allow: commands matching a deny list (`rm -rf`, `git push`, `curl|sh` patterns, writes outside the workspace) and any request from a subagent of a different workspace. Every auto decision is shown as a compact row "Permitido automaticamente: <reason>".
- Permission rules editor: `/permissions` opens a QuickPick over the project `opencode.json` `permission` key: list rules (tool, pattern, allow/ask/deny), add, edit, delete; saved preserving other keys, then offer restart. Scoped approvals in the permission card: "Sempre nesta sessão" (today's `always`) plus "Sempre neste projeto" (adds a rule to the project file).
- Pure helpers (classifier prompt, JSON parse, deny-list match, rules CRUD on a config object) in `src/core/autoMode.ts` and `src/core/permissionRules.ts` with tests.
- Acceptance: gates; unit tests.

### T66 Memory viewer and path-scoped rules (G18)
- `/memory` opens a QuickPick of the instruction files the server loads (project `AGENTS.md`, `CLAUDE.md` if present, `Config.instructions` entries, the global `~/.config/opencode/AGENTS.md` shown read-only by path but never read by the extension) plus "Novo ficheiro de regra…".
- Quick memory (Claude Code `#`): a composer message starting with `#` (not `#` followed by a digit) asks where to save it (projeto `AGENTS.md` / regras locais `.opencode/rules/notes.md`) and appends it as a bullet; it is not sent to the agent.
- Path-scoped rules (Claude Code `.claude/rules` with `paths`, Copilot `applyTo`): files `.opencode/rules/*.md` and `.github/instructions/*.instructions.md` with frontmatter `paths:`/`applyTo:` globs. When a prompt's context (chips, active file, mentioned files) matches, the rule text is added as a text part labelled "Regras: <file>" (once per session per rule). Rules without globs are always-on and are listed for adding to `instructions` instead.
- Pure helpers (frontmatter parse, glob match with `minimatch`-free logic: implement `*`, `**`, `?` and braces), selection logic) in `src/core/rules.ts` with tests.
- Acceptance: gates; unit tests.

### T67 Worktree-isolated conversations (G20)
- Command and conversation menu item "Nova conversa numa worktree": asks a branch name, runs `git worktree add ../<repo>-wt/<branch> -b <branch>` (pt-PT error if not a git repo or dirty state blocks it), starts a second `opencode serve` rooted at the worktree on a free port (reuse `src/server.ts` with a cwd parameter; one server per worktree, ref-counted), and opens an editor-tab conversation bound to it, title prefixed with the branch.
- On closing the last conversation of a worktree: a pt-PT prompt "Juntar ao ramo atual" (git merge, conflicts left to the user), "Manter worktree", "Apagar worktree" (only if no uncommitted changes, else ask again with a warning).
- Pure helpers (paths, branch name validation, port allocation, lifecycle state) in `src/core/worktrees.ts` with tests. The extension never pushes.
- Acceptance: gates; unit tests; manual flow in a temp git repo described in the report.

### T68 Browser agent and browser context (G21)
- MCP presets in the T53 panel: "Navegador (Playwright)" adds a local MCP `playwright` with command `npx @playwright/mcp@latest --headless` saved to the project config only after a pt-PT confirmation that it downloads a package. No automatic install.
- `@browser` mention (extends T58): when the `playwright` MCP is connected, inserts an instruction part asking the agent to use it on a URL the user types; otherwise a pt-PT hint to add the preset.
- "Anexar captura de página": command asking a URL, uses the connected Playwright MCP tool through a short agent prompt to take a screenshot, and attaches the returned image as a T51 image chip. Depends on T51 and T53.
- Acceptance: gates; unit tests for the preset config and mention parsing.

### T69 Multi-diff Changes view extras (G23)
- "Ver todas as alterações" in the changed-files bar (T37) opens VS Code's multi-diff editor (`vscode.changes` command) for every file changed in the session, original vs current.
- Per file in the bar: "Revisto" checkbox (stored per session, reviewed files collapse), test files (`*.test.*`, `*.spec.*`, `test/`, `tests/`, `__tests__/`) grouped under "Testes".
- Diff comments: a `CommentController` on the session's diff editors lets the user comment on lines; "Enviar comentários ao agente" sends them as one prompt `ficheiro:linha — comentário` and clears them.
- Pure helpers (grouping, test-file detection, comment prompt building) in `src/core/changesView.ts` with tests.
- Acceptance: gates; unit tests.

### T70 Output styles and custom status line (G24)
- `/output-style` picks a session style: "Padrão", "Conciso", "Explicativo", "Aprendizagem", plus custom styles from `.opencode/styles/*.md` (frontmatter `name`, `description`; body = instructions). The style text is sent as the `system` field of every prompt (SDK v1 `SessionPromptData.body.system`, verified). The active style shows in the composer bar when not "Padrão". Persisted per conversation.
- Status line: setting `opencodeChat.statusLine.command` (trusted workspaces only). The extension runs it on each turn end and model/session change with a JSON payload on stdin (model, agent, mode, session title, context %, cost, cwd, git branch) with a 2 s timeout, and shows the first line of stdout (max 120 chars, ANSI stripped) in the composer bar.
- Pure helpers (style parsing, payload building, ANSI strip) in `src/core/outputStyle.ts` with tests.
- Acceptance: gates; unit tests.

### T71 Voice dictation and read aloud (G25)
- Dictation: a microphone button in the composer. If the VS Code Speech extension (`ms-vscode.vscode-speech`) is installed, use its editor dictation: open a hidden-purpose untitled document, run `workbench.action.editorDictation.start`, and when the user clicks the button again (or after 2 s of silence detected by no text change) stop, move the text into the composer and close the document without saving. If it is not installed, the button offers to install it (pt-PT), never installs silently.
- Read aloud: a "Ler em voz alta" action on assistant turns using the webview `speechSynthesis` (pt-PT voice when available, else default), with stop. Text is the turn's plain text without code blocks.
- Pure helpers (speech text extraction) in `src/core/voice.ts` with tests.
- Acceptance: gates; unit tests; manual check described in the report.

### T72 Plugin management (G26)
- OpenCode plugins: `/plugins` lists the `plugin` array of the project `opencode.json` (npm names or file paths); add/remove with a pt-PT confirmation, saved preserving other keys, then offer restart. The global config is never written.
- Claude Code plugin bundles (union with Claude Code): "Importar plugin do Claude Code…" picks a local folder with a `.claude-plugin/plugin.json`, shows what it contains (agents, commands, skills, MCP servers, hooks) and copies the chosen parts into the project: `agents/*.md` to `.opencode/agent/` (frontmatter converted: `tools` list to OpenCode `tools` map, `model` dropped unless it exists in the server catalog), `commands/*.md` to `.opencode/command/`, `skills/` to `.opencode/skill/`, `.mcp.json` servers to the project `mcp` key, `hooks` to `.opencode/chat-hooks.json` (T62 format). Nothing is downloaded.
- Pure converters in `src/core/plugins.ts` with tests (fixtures with fake plugin content only).
- Depends on T52, T53, T62. Acceptance: gates; unit tests.

### T73 Model picker by type, with the model behind each alias
Goal: "Group the models by type in the model picker, and when I select executor, planner or another one, tell me which model is behind it by default."

1. `pickModel` (`src/conversation.ts`) groups the QuickPick with separators, pt-PT labels: first the purpose aliases of the proxy (planner, executor, fast, trivial, and auto if the provider offers it), then the proxy's models by exact name, then OpenCode Go direct, then one group per other provider. Grouping is pure logic in `src/core/`. The user's setup is not hard-coded: an alias is what the endpoint below lists, with the four tier names as a fallback when the endpoint is missing. The active model is marked. Search finds an item by label, id or real model.
2. Each alias shows the real model, its use and its fallbacks: description `agora: deepseek-v4.1-flash`, detail `Escrever código · se falhar: step-5, minimax-m4`. `auto` says that it chooses for each request.
3. The composer model pill shows it too after a selection: `executor → deepseek-v4.1-flash`, shortened so it still works at 270 px, with the full text in the tooltip and the aria-label. Any other place where the user chooses a model by hand must agree with it.
4. Source: `GET <proxy root>/model-proxy/aliases` with the provider's own bearer key, answering
   `{"version":1,"profile":"ember-sub","aliases":{"executor":{"model":"deepseek-v4.1-flash","fallbacks":["step-5","minimax-m4"],"offpeak":true,"use":"writing code"},"auto":{"model":null,"fallbacks":[],"offpeak":false,"use":"...","routes_to":["planner","executor","fast","trivial"]}}}`.
   It also lists Anthropic-named aliases such as `claude-sonnet-5-5`; they are shown only if the provider offers them as models. The base URL and the key come from `config.providers`. Only loopback addresses are called. The key stays in the extension host: never in the webview, a log, an error or a setting. Timeout 1.5 s. The answer is validated as untrusted input.
5. The answer changes with the time of day and the profile: it is read again when the picker opens and after connecting, with a short cache. If it fails or is missing (404, old proxy, other gateway), the picker works as before, with groups and no "agora:". It never blocks the picker or a send.
6. Acceptance: gates; unit tests for grouping, parsing, loopback check and fallback; one integration suite with a fake endpoint; README and CHANGELOG lines in pt-PT.

## Ordem e dependências

`T01 → T02 → (T03, T04, T05) → T06 → T06b → T07 → T06c → T10 → T11 → (T12, T13, T14, T15) → T16 → T17 → T18 → T20 → (T21, T22, T23, T24) → T25 → T26 → T30 → T31 → T32 → T33 → T35 → T34 → T36 → T39 → T37 → T38 → T40 → T41 → T42 → T43 → (T44, T45) → (T47, T48, T49, T50) → (T51–T54) → (T55–T60) → (T61–T72)`

Se o prazo apertar, a prioridade é: Fase 1, T10, T11, T14, T20, T24, T31.
