# OpenCode Chat (privado)

Chat na sidebar do VS Code para o OpenCode CLI **v1** (`opencode serve`), com os modelos do OpenCode Go. É de uso próprio e não está publicado no Marketplace.

## Requisitos

- OpenCode CLI `1.19.6`. Instala-o com `npm i -g opencode-ai@1.19.6 --allow-scripts=opencode-ai`. Não uses a v2 (`@opencode/cli`): a API é incompatível.
- Conta ligada uma vez: corre `opencode` num terminal, depois `/connect`, escolhe **OpenCode Go** e cola a key.

## Como funciona

- Ao abrires o painel **OpenCode** na Activity Bar, a extensão arranca o `opencode serve` em `127.0.0.1:4096`, com a pasta aberta como projeto.
- O servidor fica protegido por uma senha aleatória (basic auth), gerada a cada arranque.
- O chat usa o SDK `@opencode-ai/sdk@1.19.6`: o prompt é assíncrono e a resposta chega em streaming por SSE.
- As edições e os comandos `bash` pedem aprovação, segundo a configuração de permissões do OpenCode. Podes permitir uma vez, permitir sempre ou rejeitar.
- O seletor de modelo usa o formato `provider/modelo`:
  - `gateway/...`: passa pelo proxy `llm-gateway`. Os aliases `executor`, `planner` e `fast` seguem o perfil ativo do proxy (`switch.ps1 ember|ember-sub|go|auto`). O predefinido é `gateway/executor`. Requer o proxy a correr.
  - `opencode-go/...`: vai direto ao OpenCode Go, sem proxy.
  - A lista de modelos vem dos providers configurados no OpenCode; `opencodeChat.models` só filtra e ordena (modelos da lista que não existirem nos providers ficam de fora e são registados no canal de saída). Sem essa definição, aparecem todos os modelos dos providers.
  - A barra de estado mostra o estado do servidor e o modelo ativo; um clique foca o chat.
- O provider `gateway` está definido em `~/.config/opencode/opencode.jsonc`. A key é lida de `llm-gateway\.gateway-key`.
- O agente predefinido é o de `opencodeChat.defaultAgent` (`build` por omissão, que edita ficheiros); entrar no modo **Plan** põe o agente `plan` (só planeia) e sair dele volta ao `build` — ver "Modos de permissão" abaixo.

## Utilização

### Barra do compositor

Por baixo da caixa de texto há uma barra única, da esquerda para a direita:

- **`+`**: anexar um ficheiro ou a seleção — abre o mesmo menu do `@` (ver abaixo);
- **`/`**: abre o menu de comandos de barra (ver "Comandos de barra");
- **tempo da sessão**: tempo decorrido desde a primeira mensagem da sessão ativa (ex.: `57m`), atualizado a cada minuto;
- **pílula de subagentes**: `● N subagentes` (`1 subagente` no singular), com o número de subagentes (tools `task`) a correr agora e o ponto aceso quando esse número é maior que zero; um clique mostra a lista de subagentes da sessão (título e estado) e clicar numa entrada foca o bloco desse subagente na conversa;
- **pílula do modelo**: nome curto do modelo ativo e, se existir, a variante/esforço em cinzento (ex.: `muse-ember  Medium`); um clique abre o seletor de modelos;
- **pílula do modo** (à direita): ícone e nome do modo de permissão atual (`Perguntar`, `Aceitar edições` ou `Plan`); um clique alterna o modo, como o `Shift+Tab` no input;
- **enviar**: a seta para cima envia (ou põe em fila, se o agente estiver ocupado); durante um turno vira o botão de parar.

O toggle Build/Plan saiu do cabeçalho (o modo Plan substitui-o): entrar no modo **Plan** põe o agente `plan` e sair dele volta ao agente `build`, por isso já não há botões Build/Plan nem seletores de modelo/modo duplicados no cabeçalho. A barra de estado do VS Code mantém-se (estado do servidor e modelo ativo; um clique foca o chat).

### Sessões

- Os botões **Nova** e **Sessões** no cabeçalho, e os comandos `OpenCode: Nova sessão` e `OpenCode: Sessões`, criam uma sessão nova ou abrem a lista de sessões (título e data) num `QuickPick`; **Enter** retoma a sessão escolhida e o ícone de apagar de cada item apaga a sessão, com confirmação.
- A sessão ativa é guardada e reposta ao reabrir o VS Code, com o respetivo histórico.

### Comandos de barra (`/`)

- Com `/` no início do input aparece um menu filtrável (setas, **Enter** ou **Tab** escolhem, **Esc** fecha); o botão `/` da barra do compositor abre o mesmo menu.
- Comandos incorporados: `/new` (nova sessão), `/sessions`, `/compact` (resumir a sessão), `/model` (escolher o modelo), `/plan` e `/build` (mudar de agente), `/tools` (listar as ferramentas do modelo activo, com o efeito do modo de permissão em cada uma), `/undo` (desfazer a última mensagem), `/redo`, e `/init` (criar ou atualizar o `AGENTS.md`). Os comandos do projeto vindos do servidor (`GET /command`) aparecem também no menu.

### Menções (`@`) e contexto implícito

- Ao escrever `@` no input aparece um menu de ficheiros do workspace (com `@` sozinho a listar ficheiros do workspace); as setas e **Enter** escolhem, e a escolha entra como chip de ficheiro na próxima mensagem. Referências como `@src/a.ts#L10-20` incluem as linhas indicadas.
- O ficheiro ativo aparece como chip **sugerido e esbatido** (contexto implícito); um clique adiciona-o à próxima mensagem e a seleção ativa substitui-o. A definição `opencodeChat.implicitContext` (ligada por defeito) desliga esta sugestão.

### Lista de tarefas

- A lista de tarefas do agente aparece ao vivo por cima do input, com os estados pendente, em curso e feito; é colapsável.

### Modos de permissão

Um seletor de modo (pílula na barra do compositor ou `Shift+Tab` no input, que cicla `Perguntar → Aceitar edições → Plan`):

- **Perguntar** (o modo habitual): cada pedido de edição ou de `bash` aparece no chat para aprovar uma vez, sempre ou rejeitar;
- **Aceitar edições**: responde automaticamente `always` às permissões `edit` desta sessão, **sem perguntar** — aviso: as edições do agente são aplicadas sem a tua aprovação prévia nesse modo; usa-o só quando quiseres mesmo esse comportamento;
- **Plan**: usa o agente `plan` (só planeia); sair deste modo volta ao agente `build`.

Em qualquer modo, `bash` **nunca** é aprovado automaticamente: os comandos continuam a pedir aprovação. O modo não persiste entre reinícios do VS Code.

### Checkpoints

- Cada mensagem tua tem a ação **“Voltar a este ponto”**, que pede confirmação e repõe a sessão nesse ponto; depois aparece a barra **“Refazer”** (`/redo`) para refazer as mensagens revertidas. `/undo` desfaz a última mensagem.

### Fila de mensagens e teclas

- Com o agente ocupado, **Enter** põe a mensagem em fila (visível por cima do input e removível com o `×`); ela é enviada quando o agente passa a `idle`. Se um erro de quota parar a fila, podes **Retomar fila** ou **Limpar**.
- **Esc** no input para o agente; **↑** com o input vazio recupera a tua última mensagem.

### Alterações (diffs da sessão)

- A secção **“Alterações”**, por cima do input, lista os ficheiros mudados pela sessão, com as linhas adicionadas/removidas (`+`/`-`):
  - **Ver diff**: abre o diff entre o conteúdo anterior (documento virtual) e o ficheiro atual;
  - **Manter**: tira o ficheiro da lista;
  - **Desfazer**: repõe o conteúdo anterior, com confirmação (um documento com alterações não guardadas não é reposto).

### Blocos de código

Cada bloco de código tem as ações **Copiar**, **Inserir no cursor**, **Aplicar ao ficheiro** (só quando o bloco traz um caminho na linha de cima ou na info string; abre o diff antes de gravar) e **Correr no terminal** (só blocos `bash`, `sh`, `powershell`, `ps1` ou `cmd`, e só depois de uma confirmação que mostra o comando; blocos acima do limite de tamanho são recusados, com indicação para copiar o texto).

### Mensagem de commit no SCM

- O botão **“Gerar mensagem de commit”** na vista Source Control (`scm/title`) gera a mensagem a partir de `git diff --cached` (ou do diff total, se não houver nada em stage), com o modelo de `opencodeChat.commitModel` numa sessão temporária que é apagada a seguir; o resultado vai para a caixa de input do repositório. Requer um único repositório git no workspace.

### Contexto e custo

- O cabeçalho mostra os tokens da última resposta (input + cache) face ao limite de contexto do modelo, em percentagem, e o custo acumulado da sessão. A partir de 80% aparece um aviso com um botão para `/compact`.

### Limitação conhecida: root único

- O servidor OpenCode arranca com a **primeira pasta** do workspace como projeto e os caminhos relativos resolvem-se contra essa pasta. Num workspace multi-root, os ficheiros dos outros roots podem resolver mal ou não ser encontrados; usa uma pasta única por projeto.

## Atalhos e comandos

- `Ctrl+Alt+K` com texto selecionado adiciona a seleção ao chat (`@path#L10-20`).
- `Ctrl+I` no editor abre uma caixa de chat inline: a instrução é enviada com a seleção atual como contexto (ou com o ficheiro inteiro, sem seleção) pelo agente `build` e, no fim, abre o diff do ficheiro alterado. O mesmo comando está no menu de contexto do editor ("Chat inline") e na paleta de comandos.
  - Aviso de conflito: `Ctrl+I` também é o atalho do inline chat do Copilot. O nosso está registado apenas com o editor em foco e sem o inline chat visível (`editorTextFocus && !inlineChatVisible`), por isso não dispara enquanto o do Copilot está aberto — mas com o Copilot desligado, ou sem o inline dele aberto, os dois disputam a mesma tecla; nesse caso usa o comando pelo menu de contexto ou muda um dos atalhos nas Definições do teclado.
- Na lâmpada do editor (`Ctrl+.`): "Corrigir com OpenCode" sobre um diagnóstico envia a mensagem do erro, o ficheiro e as linhas ao agente `build` — e abre o diff do ficheiro no fim, como no inline; com texto selecionado, "Explicar com OpenCode" pergunta sobre a seleção ao agente `plan`. Só aparece em ficheiros do projeto.
- No menu de contexto do editor: "Adicionar seleção", "Adicionar ficheiro" e "Chat inline".
- `OpenCode: Nova sessão`, `OpenCode: Sessões`, `OpenCode: Adicionar seleção ao chat`, `OpenCode: Adicionar ficheiro ao chat`, `OpenCode: Chat inline`, `OpenCode: Gerar mensagem de commit`, `OpenCode: Reiniciar servidor`, `OpenCode: Ver logs`.

## Definições

- `opencodeChat.binaryPath` (predefinido: `opencode`; âmbito de máquina): caminho do executável do OpenCode CLI v1 (1.19.x).
- `opencodeChat.port` (`4096`): porta do `opencode serve` (só em `127.0.0.1`).
- `opencodeChat.providerID` (`opencode-go`): provider do OpenCode para os modelos.
- `opencodeChat.models`: modelos no seletor, no formato `provider/modelo`; só filtra e ordena a lista vinda dos providers configurados no OpenCode. Sem definição tua, aparecem todos os modelos dos providers.
- `opencodeChat.defaultAgent` (`build`): agente predefinido — `build` (edita) ou `plan` (só planeia).
- `opencodeChat.commitModel` (`gateway/muse-ember`): modelo (provider/modelo) da sessão temporária que gera a mensagem de commit no SCM.
- `opencodeChat.implicitContext` (`true`): sugere o ficheiro ativo (ou a seleção, que o substitui) como chip esbatido no chat; desliga esta sugestão.

## Desenvolvimento

```powershell
npm install
npm run typecheck
npm run build
npm test             # testes unitários (node:test)
npm run test:e2e     # e2e com o OpenCode real (precisa do proxy llm-gateway a correr)
npm run package      # gera opencode-chat-<versão>.vsix (vsce já vem das devDependencies)
code --install-extension .\opencode-chat-<versão>.vsix --force
```

## Estrutura

- `src/extension.ts`: ativação e comandos.
- `src/server.ts`: processo `opencode serve`.
- `src/opencodeClient.ts`: ligação ao SDK (sessões, prompt, permissões, eventos).
- `src/chatView.ts`: webview e o estado do chat.
- `src/context.ts`: seleção e ficheiro do editor.
- `src/protocol.ts` e `src/bridgeTypes.ts`: contratos entre as partes.
- `src/core/`: lógica pura e testável (sem imports de `vscode`), incluindo a barra do compositor (`composerBar.ts`).
- `media/chat.js` e `media/chat.css`: interface do chat.
- `test/unit/`: testes unitários; `test/e2e/` e `test/integration/`: testes com OpenCode/VS Code reais.
