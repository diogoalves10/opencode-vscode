# OpenCode Chat

Chat na sidebar do VS Code para o OpenCode CLI **v1** (`opencode serve`), com os modelos do OpenCode Go. Licença MIT; ver `LICENSE`.

## Requisitos

- OpenCode CLI `1.19.6`. Instala-o com `npm i -g opencode-ai@1.19.6 --allow-scripts=opencode-ai`. Não uses a v2 (`@opencode/cli`): a API é incompatível.
- Conta ligada uma vez: corre `opencode` num terminal, depois `/connect`, escolhe **OpenCode Go** e cola a key.

## Como funciona

- Ao abrires o painel **OpenCode** na Activity Bar, a extensão arranca o `opencode serve` em `127.0.0.1:4096`, com a pasta aberta como projeto.
- O servidor fica protegido por uma senha aleatória (basic auth), gerada a cada arranque.
- O chat usa o SDK `@opencode-ai/sdk@1.19.6`: o prompt é assíncrono e a resposta chega em streaming por SSE.
- As edições e os comandos `bash` seguem a configuração de permissões do OpenCode em `opencode.jsonc` (`permission`): por omissão o OpenCode permite tudo, por isso sem essa configuração não aparece pedido de aprovação; quando uma chave está em `ask`, o pedido aparece no chat e podes permitir uma vez, permitir sempre ou rejeitar (ver `/tools` e "Modos de permissão" abaixo).
- **Subagentes** (tool `task`): os pedidos de permissão deles aparecem na conversa que os lançou, com a linha `Subagente: <título>`, e a resposta vai para a sessão do subagente. Os subagentes herdam as permissões da conversa: o modo atual aplica-se a eles, e um **Permitir sempre** dado na conversa (ou num subagente dela) aprova sem perguntar os pedidos dos subagentes com o mesmo tipo e padrões equivalentes (ex.: a mesma pasta fora do workspace).
- O seletor de modelo usa o formato `provider/modelo`:
  - `gateway/...`: passa por um proxy local compatível com OpenAI que expõe aliases (ex.: `executor`, `planner`, `fast`) para os modelos configurados. O predefinido é `gateway/executor`. Requer o proxy a correr.
  - `opencode-go/...`: vai direto ao OpenCode Go, sem proxy.
  - A lista de modelos vem dos providers configurados no OpenCode; `opencodeChat.models` só filtra e ordena (modelos da lista que não existirem nos providers ficam de fora e são registados no canal de saída). Sem essa definição, aparecem todos os modelos dos providers.
  - **Seletor de modelo por finalidade:** o seletor (`/model` sem argumentos ou a pílula `Modelo:`) mostra primeiro os aliases do proxy (**Por finalidade**) e depois todos os outros modelos por capacidade: **Mais capazes**, **Capacidade média** e **Mais simples**, do mais forte para o mais fraco. A capacidade é o Intelligence Index da Artificial Analysis (dezembro de 2026, medido no esforço máximo), guardado em `src/core/modelRating.ts`. Um modelo sem índice fica em **Sem avaliação**, por provider. O modelo ativo vem marcado. Cada alias mostra o modelo real por omissão (`agora: …`), o uso e os fallbacks; o `auto` diz que escolhe o modelo em cada pedido. Precisa de um proxy local que responda a `/model-proxy/aliases`; sem essa resposta, ficam só os grupos, sem `agora:`.
  - A barra de estado mostra o estado do servidor e o modelo ativo; um clique foca o chat. Quando o modelo ativo é um alias conhecido, o tooltip indica também o modelo real (`Modelo: gateway/executor → deepseek-v4.1-flash`).
- O provider `gateway` está definido em `~/.config/opencode/opencode.jsonc`. A key do proxy é lida do ficheiro de credenciais configurado nesse provider (fora do repositório).
- O agente predefinido é o de `opencodeChat.defaultAgent` (`build` por omissão, que edita ficheiros); entrar no modo **Plan** põe o agente `plan` (só planeia) e sair dele volta ao `build` — ver "Modos de permissão" abaixo.

## Utilização

### Barra do compositor

Por baixo da caixa de texto há uma barra única, da esquerda para a direita:

- **`+`**: anexar um ficheiro ou a seleção — abre o mesmo menu do `@` (ver abaixo);
- **`/`**: abre o menu de comandos de barra (ver "Comandos de barra");
- **tempo da sessão**: tempo decorrido desde a primeira mensagem da sessão ativa (ex.: `57m`), atualizado a cada minuto;
- **pílula de subagentes**: `● N subagentes` (`1 subagente` no singular), com o número de subagentes (tools `task`) a correr agora e o ponto aceso quando esse número é maior que zero; um clique mostra a lista de subagentes da sessão (título e estado) e clicar numa entrada foca a linha da tool `task` desse subagente na conversa;
- **pílula do modelo** (`Modelo: …`): nome curto do modelo ativo e, quando ele é um alias conhecido, o modelo real atrás dele (`executor → deepseek-v4.1-flash`). O modelo real encolhe primeiro quando falta espaço, e o texto completo fica no tooltip. Um clique abre o seletor de modelos por finalidade (ver "Como funciona"; os prefixos `Modelo:`, `Esforço:` e `Modo:` escondem-se abaixo de 470px de largura);
- **pílula do esforço** (logo a seguir à do modelo, só quando o modelo ativo tem variantes de esforço declaradas — `variants` em `config.providers`; sem essa declaração, a pílula fica escondida): mostra `Esforço:` e a variante guardada desse modelo (ex.: `Esforço: high`) ou `Padrão`; um clique abre um menu com `Padrão` primeiro e as variantes do modelo pela escala conhecida (`none`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`; nomes fora dessa escala ficam depois, pela ordem do servidor) — a escolha vale para os prompts seguintes desse modelo, fica guardada por modelo (mudar de modelo repõe a escolha dele) e aparece também na linha de total de cada turno (ex.: `in 35k · out 167 · $0,00 · high`);
- **pílula do modo** (à direita, `Modo: …`): ícone e nome do modo de permissão atual (`Perguntar`, `Aceitar edições` ou `Plan`); um clique abre um menu para escolher o modo (setas, Enter, Esc); o `Shift+Tab` no input continua a alternar;
- **enviar**: a seta para cima envia (ou põe em fila, se o agente estiver ocupado); durante um turno vira o botão de parar.

O toggle Build/Plan saiu do cabeçalho (o modo Plan substitui-o): entrar no modo **Plan** põe o agente `plan` e sair dele volta ao agente `build`, por isso já não há botões Build/Plan nem seletores de modelo/modo duplicados no cabeçalho. A barra de estado do VS Code mantém-se (estado do servidor e modelo ativo; um clique foca o chat).

### Declarar variantes de esforço num modelo

- A pílula do esforço só aparece quando o modelo ativo traz `variants` em `config.providers`. Para declarar variantes num provider personalizado (ou acrescentá-las a um modelo de um provider existente), define `provider.<provider>.models.<modelo>.variants` no `opencode.jsonc`: cada chave é o nome da variante que aparece no menu (`low`, `high`, …) e cada valor são as opções passadas ao provider quando essa variante é escolhida — por exemplo, `reasoningEffort` nos providers compatíveis com OpenAI:

```jsonc
{
  "provider": {
    "gateway": {
      "models": {
        "muse-ember": {
          "variants": {
            "low": { "reasoningEffort": "low" },
            "high": { "reasoningEffort": "high" }
          }
        }
      }
    }
  }
}
```

- A extensão só lê os nomes das chaves de `variants`; é o servidor OpenCode que, ao receber a variante escolhida no prompt, junta essas opções às do modelo antes de chamar o provider. Os modelos sem `variants` não têm escolha de esforço (a pílula fica escondida); ver também `/effort` e o comando `OpenCode: Alternar esforço` em "Comandos de barra" e "Atalhos e comandos".

### Sessões

- Os botões **Nova** e **Sessões** no cabeçalho, e os comandos `OpenCode: Nova sessão` e `OpenCode: Sessões`, criam uma sessão nova ou abrem a lista de sessões (título e data) num `QuickPick`; **Enter** retoma a sessão escolhida e os ícones de cada item permitem fixar/desfixar, arquivar/desarquivar, mudar o nome e apagar (com confirmação). A lista vem organizada em **Fixadas** e **Recentes** (as fixadas sempre primeiro), procura pelo título/data no filtro, e as arquivadas ficam atrás do item «Mostrar arquivadas (N)».
- A sessão ativa é guardada e reposta ao reabrir o VS Code, com o respetivo histórico.
- Só ficam visíveis as últimas 5 sessões do projeto (`opencodeChat.maxSessions`; `0` = sem limite). Por omissão (`opencodeChat.sessionRetention`: `"archive"`) as mais antigas além do limite são **arquivadas só nesta extensão** — nada é apagado no servidor; com `"delete"` voltam a ser apagadas do OpenCode, como antes. As sessões fixadas e as abertas numa conversa nunca são retidas. Com `opencodeChat.autoArchiveDays` (em dias; `0` = desligado) as sessões sem atividade são arquivadas automaticamente.

### Chat num separador do editor

- O botão no título do editor (e o comando `OpenCode: Abrir chat num separador`) abre uma **conversa nova** como **separador do editor**, ao lado do ficheiro activo (ou na coluna activa quando não há editor aberto). Cada separador é uma conversa independente, com a sua própria sessão, estado do compositor, fila de mensagens, permissões e alterações; podes ter vários abertos ao mesmo tempo que a sidebar, cada um a pintar só a sua sessão.
- O botão no título da sidebar **move a conversa atual para um separador**: o separador continua a mesma sessão e a sidebar começa uma sessão nova.
- Os separadores sobrevivem a um reload da janela do VS Code: ao reabrir, cada um volta a ligar-se à sessão que tinha. Fechar um separador não apaga a sessão no servidor nem rejeita permissões pendentes — ficam por responder no servidor e voltam a aparecer se reabrires essa sessão (na lista de sessões, por exemplo).

### Conversas numa worktree

- O comando **`OpenCode: Nova conversa numa worktree`** (`opencodeChat.newWorktreeConversation`) pede o nome de um ramo novo, corre `git worktree add ../<repo>-wt/<ramo> -b <ramo>` (a pasta fica ao lado da raiz do repositório, numa pasta `<repo>-wt`) e abre a conversa num separador do editor com o título `[<ramo>] …`. O nome do ramo é validado antes de criar seja o que for (sem espaços nem caracteres que o git recuse, e não pode já existir); cancelar não cria nada.
- Cada worktree tem o **seu próprio servidor** `opencode serve`, numa porta livre e com a raiz da worktree como projeto: a conversa só toca nos ficheiros dessa pasta. Uma segunda conversa aberta na mesma worktree reutiliza o mesmo servidor.
- Ao fechar a **última** conversa de uma worktree, o servidor dessa worktree para e a extensão pergunta em pt-PT: **Juntar ao ramo atual** (`git merge <ramo>` no repositório principal — os conflitos ficam para ti, nunca são resolvidos sozinhos), **Manter worktree** (a pasta e o ramo ficam) ou **Apagar worktree**. Apagar só corre `git worktree remove` com a worktree limpa; com alterações por commitar pergunta **outra vez**, com aviso modal, e só então usa `--force`. O ramo nunca é apagado em silêncio e nunca há push.
- **Limitação:** nestas conversas as alterações **não** aparecem marcadas no editor (sem decorações nem CodeLens **Manter | Desfazer | Ver diff**) — ficam na lista de alterações do chat, com **Manter**/**Desfazer**/**Ver diff** (aí o **Ver diff** mostra o patch em bruto). As conversas de uma worktree não são repostas depois de um reload da janela.

### Comandos de barra (`/`)

- Com `/` no início do input aparece um menu filtrável (setas, **Enter** ou **Tab** escolhem, **Esc** fecha); o botão `/` da barra do compositor abre o mesmo menu.
- Comandos incorporados: `/new` (nova sessão), `/sessions`, `/compact` (resumir a sessão), `/model` (escolher o modelo), `/effort` (escolher o esforço do modelo: sem argumentos mostra as opções, `/effort high` escolhe uma variante, `/effort default` volta ao `Padrão`), `/plan` e `/build` (mudar de agente), `/permissions` (regras de permissão do projeto), `/tools` (listar as ferramentas do modelo activo, com o efeito do modo de permissão em cada uma), `/skills` (listar as skills carregadas pelo servidor — do projeto, globais como `~/.claude/skills` e incorporadas —, com descrição e ficheiro de cada uma), `/undo` (desfazer a última mensagem), `/redo`, e `/init` (criar ou atualizar o `AGENTS.md`). Os comandos do projeto vindos do servidor (`GET /command`) aparecem também no menu.

#### `/tools`: ferramentas do modelo ativo

- `/tools` é um comando **local**, tratado pela extensão e **não enviado ao modelo**: mostra, num bloco colapsável no chat com cabeçalho `Tools · <modelo> · N`, as ferramentas que o agente e o modelo atuais recebem do servidor OpenCode — uma linha por ferramenta, com o nome e a primeira frase da descrição; expandir uma linha mostra a descrição completa e os nomes dos parâmetros.
- Junto de cada ferramenta, um rótulo indica o efeito do modo de permissão atual, do agente ativo e da configuração de permissões do servidor:
  - **livre**: sem chave de permissão (ex.: `read`, `glob`, `grep`, `list`, `task`, `skill`) ou com a chave em `allow` na configuração do servidor — nunca pede aprovação;
  - **automática**: a configuração do servidor está em `ask`, mas o modo **Aceitar edições** auto-aprova a chave `edit` nesta sessão (em qualquer modo, `bash` e `webfetch` nunca são auto-aprovados);
  - **pergunta**: a configuração do servidor está em `ask` e o modo atual não auto-aprova — cada uso pede aprovação no chat;
  - **negada**: a configuração do servidor está em `deny`, ou é o agente `plan`, que **nega as edições por omissão** (as tools `edit`/`write`/`patch`/`apply_patch`/`multiedit` aparecem negadas, salvo se a configuração do servidor disser outra coisa);
  - **depende do comando**: a `bash` está definida na configuração do servidor como um mapa por comando — o efeito varia com o comando concreto.
- Por trás destes rótulos está a configuração de permissões do OpenCode em `opencode.jsonc`: **por omissão o OpenCode permite tudo** — sem `permission` definido, as chaves `edit`, `bash` e `webfetch` valem `allow` e não aparece nenhum pedido. Só quando defines `permission` (em `allow`/`ask`/`deny`, no global ou por agente, ganhando o do agente ativo) é que uma ferramenta passa a perguntar ou fica negada — com a exceção do agente `plan`, cuja omissão para a `edit` é `deny`. A linha de resumo do bloco (`Livres: N · Perguntam: … · Automáticas: … · Negadas: … · Depende do comando: …`, só com os grupos não vazios) junta o mesmo efeito por grupo.

### Perguntas laterais (`/btw`)

- `/btw <pergunta>` faz uma pergunta lateral **sem entrar na conversa**: a extensão ramifica a sessão atual, pergunta ao ramo com o mesmo modelo e o agente `plan` (só leitura) e mostra a resposta num **cartão por cima do compositor**, que podes fechar. A conversa principal não é tocada (nem mensagem, nem revert, nem paragem) e podes perguntar com o agente a trabalhar.
- O ramo é temporário: tem o título `[btw] …`, **nunca aparece na lista de sessões** nem conta para o limite de `opencodeChat.maxSessions`, e é apagado ao fechar o cartão, quando um novo `/btw` o substitui, quando trocas de sessão ou quando a conversa fecha. Forks `[btw]` que fiquem para trás (por exemplo depois de um crash) são apagados no arranque da extensão.
- Selecionar texto numa resposta do assistente mostra o botão **“Perguntar sobre isto”**: um clique pré-preenche o compositor com `/btw` e o texto selecionado em linhas `> ` (a citação é cortada nos 4000 caracteres, na última linha inteira).

### Menções (`@`) e contexto implícito

- Ao escrever `@` no input aparece um menu de ficheiros do workspace (com `@` sozinho a listar ficheiros do workspace); as setas e **Enter** escolhem, e a escolha entra como chip de ficheiro na próxima mensagem. Referências como `@src/a.ts#L10-20` incluem as linhas indicadas.
- O ficheiro ativo aparece como chip **sugerido e esbatido** (contexto implícito); um clique adiciona-o à próxima mensagem e a seleção ativa substitui-o. A definição `opencodeChat.implicitContext` (ligada por defeito) desliga esta sugestão.

### Navegador (Playwright)

- No painel `/mcp` (e em `OpenCode: Gerir servidores MCP`) há o preset **“Navegador (Playwright)”**, que só aparece quando o projeto ainda não tem um servidor MCP `playwright`. Aceitar grava um servidor MCP local no `opencode.json` do projeto (`npx @playwright/mcp@latest --headless`, com `cmd /c` no Windows) — **nada é descarregado sem o teu consentimento**: o pacote só é descarregado e corrido quando o servidor OpenCode arrancar a seguir, e a confirmação avisa que pode ser preciso um navegador instalado. Se o projeto só tiver `opencode.jsonc`, nada é escrito.
- Com o servidor `playwright` ligado, `@browser` pede o URL e `@browser:<URL>` fecha logo com o URL (só `http`/`https`). O URL entra no prompt como instrução para o agente abrir a página com as tools do MCP, e o conteúdo da página é tratado como dado, nunca como instrução. Sem servidor ligado aparece um aviso em pt-PT com **Adicionar preset**, **Ligar** ou **Reiniciar servidor** (quando o preset está guardado mas o servidor ainda não o carregou).
- O comando **`OpenCode: Anexar captura de página`** pede um URL, corre uma sessão temporária que só pode usar `browser_navigate` e `browser_take_screenshot` e junta a captura como imagem no compositor.

### Lista de tarefas

- A lista de tarefas do agente aparece ao vivo por cima do input, com os estados pendente, em curso e feito; é colapsável.

### Tarefas em execução (`/tasks`)

- `/tasks` e a pílula **`N tarefas`** (`1 tarefa` no singular) da barra do compositor listam o que está a correr nesta conversa — subagentes (sessões filhas da tool `task`) e ferramentas `bash` — com o tempo decorrido. É outra lista: a de cima é o plano de tarefas do agente. A pílula só aparece com tarefas em execução.
- Cada tarefa tem **Ver**, que rola até ao bloco da tool no chat. Só os subagentes com sessão filha conhecida têm **Parar**, e esse **Parar** aborta **apenas** esse subagente: a volta principal continua até ao fim (a linha da tool `task` fica em erro). Uma ferramenta `bash` isolada não pode ser parada (o SDK v1 não tem endpoint para isso), por isso só tem **Ver**. O id vem do webview e é validado contra as tarefas a correr desta conversa antes de abortar.
- Com `opencodeChat.notifyOnFinish` (ligada por omissão), uma conversa que **não está visível** avisa `Concluído: <título>` (com **Abrir**) quando acaba uma volta: uma notificação por volta, e nenhuma se paraste a volta.

### Modos de permissão

Um seletor de modo (pílula na barra do compositor ou `Shift+Tab` no input, que cicla `Perguntar → Aceitar edições → Automático → Plan`):

- **Perguntar** (o modo habitual): cada pedido de edição ou de `bash` aparece no chat para aprovar uma vez, sempre ou rejeitar — quando a configuração de permissões do servidor está em `ask`; por omissão o OpenCode permite tudo (sem `permission` em `opencode.jsonc` não chega a haver pedido, ver `/tools`);
- **Aceitar edições**: responde automaticamente `always` às permissões `edit` desta sessão, **sem perguntar** — aviso: as edições do agente são aplicadas sem a tua aprovação prévia nesse modo; usa-o só quando quiseres mesmo esse comportamento;
- **Automático**: cada pedido é julgado por um classificador **antes** de aparecer no chat — aviso: aprova sozinho pedidos que respondem `"allow"` (uma vez, nunca “sempre”), sem a tua aprovação prévia. Primeiro corre uma lista de negação (apagar recursivo forçado, `git push`, transferências executadas por interpretadores, elevação de privilégios, escrita fora do workspace, ficheiros de configuração/segredos, subagentes de outra pasta): qualquer correspondência, dúvida ou resposta inválida mostra o cartão normal. O resto vai a uma sessão temporária com o agente `plan` e **sem ferramentas**, que responde só `allow`/`ask` em JSON; um `allow` responde `once` e aparece como linha “Permitido automaticamente: …” no chat. O modelo é `opencodeChat.autoMode.model` (vazio = o modelo da conversa). Entrar neste modo nunca aprova pedidos que já estão no ecrã;
- **Plan**: usa o agente `plan` (só planeia); sair deste modo volta ao agente `build`.

Nos modos **Perguntar**, **Aceitar edições** e **Plan**, `bash` **nunca** é aprovado automaticamente (em **Aceitar edições** só as `edit` são auto-aprovadas). O modo não persiste entre reinícios do VS Code.

#### Regras de permissão do projeto

- O cartão de permissão tem dois botões “sempre”: **Sempre nesta sessão** (aprova pedidos iguais só nesta sessão do servidor) e **Sempre neste projeto** (escreve uma regra `allow` no `opencode.json` do projeto, depois de confirmares as linhas exatas; cancelar não responde nada e o cartão fica ativo).
- O comando **`/permissions`** abre o editor das regras do projeto (ferramenta, padrão, ação `allow`/`ask`/`deny`): adicionar, editar (a posição mantém-se; a última regra que casa ganha) e apagar, sempre a preservar as outras chaves do ficheiro e a oferecer reiniciar o servidor. Um `allow` amplo (`bash`/`*` com padrão `*`) e uma regra que tira o efeito a um `deny` existente pedem confirmação modal explícita.
- O editor só escreve no `opencode.json`: se o projeto tiver só `opencode.jsonc`, explica isso e não muda nada.

### Checkpoints

- Cada mensagem tua tem a ação **“Voltar a este ponto”**, que pede confirmação e repõe a sessão nesse ponto; depois aparece a barra **“Refazer”** (`/redo`) para refazer as mensagens revertidas. `/undo` desfaz a última mensagem.

#### Variantes de “Voltar a este ponto”

A ação **“Voltar a este ponto”** abre um menu com quatro opções (todas desativadas com o agente ocupado ou quando a mensagem ainda não tem id do servidor):

- **Código e conversa**: repõe a conversa e os ficheiros antes dessa mensagem;
- **Só a conversa**: ramifica a sessão antes dessa mensagem e muda esta conversa para o ramo — os ficheiros ficam como estão e a sessão original não é apagada;
- **Só o código**: desfaz as alterações de ficheiros feitas **dessa mensagem em diante** e mantém a conversa. Pede uma confirmação modal que **lista os ficheiros** (criado, modificado ou apagado); cancelar não escreve nada. Um ficheiro que tenhas alterado à mão depois do agente **não é desfeito** e aparece no fim como “não desfeito (alterado à mão)”, e um ficheiro criado pela sessão só é apagado se o conteúdo ainda for o que o agente escreveu. Fica desativada quando não há alterações de ficheiros a partir dessa mensagem;
- **Resumir a partir daqui**: ramifica na mensagem, resume o ramo com o modelo atual e muda para ele; se o resumo falhar, o ramo é apagado e ficas na conversa original.

### Memória e regras do projeto (`/memory`)

- `/memory` abre uma lista com os ficheiros de instruções do projeto: `AGENTS.md` e `CLAUDE.md` (quando existem), os ficheiros de regra, as entradas de `instructions` do servidor e o item **Novo ficheiro de regra…** (cria `.opencode/rules/<nome>.md`, perguntando o nome e os globs). Escolher um ficheiro do projeto abre-o no editor; o `AGENTS.md` global (`~/.config/opencode/AGENTS.md`) aparece **só pelo caminho** — a extensão nunca o lê nem o abre, e oferece apenas copiar o caminho.
- **Nota rápida:** uma mensagem do compositor numa só linha que comece por `#` (exceto `##`, um `#` sozinho ou `#` seguido de um dígito) **não é enviada ao agente**: a extensão pergunta onde a guardar — `AGENTS.md` do projeto ou `.opencode/rules/notes.md` — e acrescenta `- <nota>` no fim do ficheiro (escrita só de acrescento, sem reescrever o ficheiro inteiro).
- **Regras por caminho:** os ficheiros `.opencode/rules/*.md` (frontmatter `paths:`) e `.github/instructions/*.instructions.md` (frontmatter `applyTo:`) só vão com a mensagem quando o contexto dessa mensagem (chips, ficheiros mencionados e texto) casa com os globs — como parte de texto `Regras: <ficheiro>`, **uma vez por sessão** e por regra (se o texto da regra mudar, volta a ser enviada). Uma regra sem globs é sempre activa e nunca é anexada: o `/memory` oferece **Carregar sempre: <regra>**, que a acrescenta às `instructions` do `opencode.json` do projeto depois de confirmares.

### Fila de mensagens e teclas

- Com o agente ocupado, **Enter** põe a mensagem em fila (visível por cima do input e removível com o `×`); ela é enviada quando o agente passa a `idle`. Se um erro de quota parar a fila, podes **Retomar fila** ou **Limpar**.
- **Esc** no input para o agente; **↑** com o input vazio recupera a tua última mensagem.

### Tools compactas

- Cada tool é **uma linha** sem cartão nem texto de estado: ponto de estado (cinzento pendente, acento a pulsar a correr, verde concluído, vermelho erro) + verbo + argumento curto — ex.: `● Read README.md`, `● Bash New-Item -ItemType Directory …` (só a primeira linha do comando, em mono e com reticências), `● Edit src/x.ts +3 −1`, `● Skill deep-research`, `● Grep "padrão" em src/`.
- Abaixo da linha, só quando há um resultado útil, aparece um resumo recolhido de uma linha ao estilo `⎿ 12 linhas` ou `⎿ erro: <primeira linha do erro>`. Clicar na linha (ou **Enter**/**Espaço**, com `aria-expanded`) expande a entrada e a saída completas; recolhida por omissão.
- Tools de leitura seguidas (`read`, `glob`, `grep`, `list`) agrupam-se numa linha — ex.: `Leu 3 ficheiros, pesquisou 2 padrões` — expansível para as linhas individuais indentadas.
- Uma tool `task` é a linha `● Task <título> · <agente> · N tools · <duração>`, com o ponto a pulsar enquanto corre; expandida, mostra as tools da sessão filha como linhas indentadas. O bloco grande de subagente desapareceu: o id da sessão filha fica só no `title` (tooltip) da linha.
- Já não há linha de custo por passo: no fim de cada turno do assistente fica **uma** linha discreta com o total do turno (ex.: `in 28,6k · out 167 · $0,00`); o detalhe por passo (input, output, reasoning, cache e custo) fica no `title` dessa linha.

### Alterações (diffs no chat e barra de ficheiros alterados)

- A tool de edição mostra o **diff inline** no chat, por baixo da sua linha compacta: a própria linha da tool traz o caminho do ficheiro (clicável), as contagens `+N −M`, o marcador `novo` quando o ficheiro foi criado e os botões **Ver diff**, **Manter** e **Desfazer** à direita (que descem para a linha de baixo quando o painel é estreito); o corpo traz as linhas `+`/`−` coloridas pelas variáveis do tema de diff, com números de linha, o contexto longo recolhido (`… N linhas …`) e no máximo cerca de 30 linhas visíveis, com **Mostrar tudo** para expandir. Depois de **Manter** ou **Desfazer**, o corpo recolhe-se de novo e fica só a linha da tool, com o rótulo `mantido`/`desfeito`.
  - **Ver diff**: abre o diff do VS Code entre o conteúdo anterior (documento virtual) e o ficheiro atual;
  - **Manter**: tira o ficheiro da lista de alterações, sem tocar no disco;
  - **Desfazer**: repõe o conteúdo anterior nesse ficheiro, com confirmação (um documento com alterações não guardadas não é reposto; um ficheiro criado nesta sessão é apagado). Nunca usa `session.revert`.
- Por cima do compositor, a barra recolhível de ficheiros alterados (`N ficheiros alterados +A −D`, com **Manter tudo** / **Desfazer tudo**) substitui o antigo painel de alterações: ao expandir, lista cada ficheiro mudado pela sessão com as suas contagens e os mesmos **Ver diff** / **Manter** / **Desfazer** por ficheiro. **Desfazer tudo** pede uma só confirmação e repõe todos os ficheiros listados (os criados nesta sessão são apagados). O diff inline vem do metadata da tool de edição e, quando não vem, do `session.diff` da sessão.
- **Ver todas** abre, num só editor multi-diff do VS Code, todas as alterações visíveis da sessão (antes contra o ficheiro atual); os ficheiros que mudaram depois do agente e já não têm “antes” fiável ficam de fora, com aviso em pt-PT. Cada ficheiro tem uma caixa **Revisto**: marcada, a linha recolhe (só caixa, contagens e nome; desmarcar volta a mostrar as acções) e a barra mostra `N de M revistos`; a marca fica guardada por sessão e deixa de valer sozinha se o agente voltar a mudar o ficheiro. Os ficheiros de teste (`*.test.*`, `*.spec.*`, `test/`, `tests/`, `__tests__/`) agrupam-se no fim, sob o subtítulo **Testes**, quando há também outros ficheiros.
- Nos diffs abertos por **Ver diff** / **Ver todas** podes comentar linhas do lado modificado (**OpenCode: Adicionar comentário**, no menu de contexto do comentário): um comentário por thread, **Apagar** no título da thread, e **Enviar comentários ao agente** (no título da thread, na paleta e no botão **Enviar comentários (N)** da barra) envia-os todos num só prompt `ficheiro:linha — comentário`, ordenado por ficheiro e linha, e limpa-os só depois de aceites (com o agente ocupado entram na fila). Os comentários caem ao trocar de sessão, ao fechar a conversa e quando o ficheiro sai da lista (Manter/Desfazer).

### Alterações no editor

- Quando o agente altera um ficheiro aberto — ou um que abras depois — o editor mostra essas alterações: as linhas adicionadas/alteradas com o fundo de linha inserida do tema e uma marca na régua vertical (`overviewRuler`), e as linhas removidas como uma marca na margem junto à linha onde estavam, com o texto antigo no hover (passar o rato sobre a marca).
- No topo do ficheiro e por cada bloco alterado há CodeLens **Manter | Desfazer | Ver diff**, com a mesma lógica dos botões do chat: **Manter** desmarca sem tocar no disco e **Desfazer** por bloco repõe só esse bloco (`reverseApply` só desse hunk, com confirmação e recusa de editor sujo), deixando o resto das alterações como está; **Ver diff** abre o diff do ficheiro inteiro. As decorações e as CodeLens desaparecem ao Manter/Desfazer (do ficheiro ou do bloco), ao trocar de sessão, ou quando o ficheiro é editado de forma a que o bloco já não bate certo com o patch.
- Funciona **com ou sem git**: com git, a partir dos snapshots/`session.diff` da sessão; sem git, a partir do diff que a própria tool de edição traz no metadata — quando esse patch está completo e ainda bate certo com o ficheiro atual, caso contrário o bloco simplesmente não decora (nunca se escreve pelo Desfazer se não bate certo).
- Para navegar entre alterações, os comandos **`OpenCode: Alteração seguinte`** (`opencodeChat.nextChange`) e **`OpenCode: Alteração anterior`** (`opencodeChat.previousChange`) saltam de bloco em bloco no editor ativo; **não têm atalho de teclado por omissão** — atribui-lhes um nas Definições do teclado se os quiseres com tecla.

### Blocos de código

Cada bloco de código tem as ações **Copiar**, **Inserir no cursor**, **Aplicar ao ficheiro** (só quando o bloco traz um caminho na linha de cima ou na info string; abre o diff antes de gravar) e **Correr no terminal** (só blocos `bash`, `sh`, `powershell`, `ps1` ou `cmd`, e só depois de uma confirmação que mostra o comando; blocos acima do limite de tamanho são recusados, com indicação para copiar o texto).

### Mensagem de commit no SCM

- O botão **“Gerar mensagem de commit”** na vista Source Control (`scm/title`) gera a mensagem a partir de `git diff --cached` (ou do diff total, se não houver nada em stage), com o modelo de `opencodeChat.commitModel` numa sessão temporária que é apagada a seguir; o resultado vai para a caixa de input do repositório. Requer um único repositório git no workspace.

### Contexto e custo

- O cabeçalho mostra os tokens da última resposta (input + cache) face ao limite de contexto do modelo, em percentagem, e o custo acumulado da sessão. A partir de 80% aparece um aviso com um botão para `/compact`.
- No fim de cada turno do assistente, uma linha discreta traz o total desse turno (ex.: `in 28,6k · out 167 · $0,00`, com a variante de esforço usada no fim quando conhecida: `… · $0,00 · high`) — não há linha de custo por passo; o detalhe por passo fica no `title` dessa linha.

### Ver agentes (agent-traces)

- O botão **Agentes** no cabeçalho da conversa (sidebar e separadores), ao lado de **Sessões**/**Nova**, e o comando **`OpenCode: Ver agentes`** abrem a página do agent-traces (projeto local em `opencodeChat.tracesPath`). A página abre no **Simple Browser** do VS Code, ao lado do editor, com esta conversa (sessão ativa) já selecionada (`?dir=<pasta>&session=<sessão>`).
- Se o servidor do agent-traces já estiver a responder em `127.0.0.1` (`opencodeChat.tracesPort`, predefinido `4310`), ele é usado tal qual. Senão a extensão arranca-o escondido a partir de `opencodeChat.tracesPath` (predefinido `C:\Users\example\agent-traces` — ajusta-o à pasta do teu checkout): `node src/server/main.ts --dir <pasta do workspace> --port <porta>`, compilando a UI (`npm run build`) só se faltar o `public/app.js`, e espera até 30 s pela saúde (`GET /api/projects`). Ao fechar o VS Code, só para o servidor que a própria extensão arrancou — o que já corria (ex.: `scripts/start.ps1` do agent-traces) fica de pé.
- Na lista da **pílula de subagentes** da barra do compositor, cada subagente com sessão filha conhecida tem a acção secundária **Ver no trace**, que abre a mesma página com `session=<sessão filha>`; clicar na linha continua a focar o bloco da tool `task` na conversa.

### Sugestões de código e próxima edição

- Com `opencodeChat.completions.enabled=true` e um modelo rápido em `opencodeChat.completions.model`, o editor mostra texto fantasma enquanto escreves (Tab aceita, Ctrl+Seta aceita a próxima palavra). O endpoint é `opencodeChat.completions.baseURL` ou, vazio, o `baseURL` do provider do modelo do chat; a chave guarda-se com **OpenCode: Definir chave das sugestões**, só no cofre do VS Code e só para a origem desse endpoint. Nada disto corre por omissão, nada sai de ficheiros como `.env`, e um repositório não pode mudar o endpoint nem desligar a chave.
- Com `opencodeChat.completions.nextEdit=true`, depois de editar ou aceitar uma sugestão a extensão pede a próxima edição provável numa janela de ±30 linhas: seta na margem + diff fantasma, **Tab** salta para ela e **Tab** outra vez aplica, **Esc** dispensa. Sem nada visível, Tab e Esc mantêm a função normal.
- Barra de estado **Sugestões: ligadas/desligadas** (clique liga/desliga) e **OpenCode: Alternar sugestões nesta linguagem** para desligar uma linguagem só. Três falhas seguidas pausam um minuto.

### Estilos de saída e linha de estado

- `/output-style` (sem argumentos mostra a lista; `/output-style <nome>` escolhe logo) define o estilo de saída desta conversa: **Padrão**, **Conciso**, **Explicativo**, **Aprendizagem** e os estilos de `.opencode/styles/*.md` (frontmatter `name` e `description`; o corpo são as instruções). O texto do estilo vai como instrução de sistema em cada prompt, a escolha fica **guardada por conversa** (um ramo herda o estilo da sessão de origem) e a barra do compositor mostra uma pílula com o estilo quando não é o Padrão.
- `opencodeChat.statusLine.command` corre um comando teu **no fim de cada volta** (e quando o modelo ou a sessão muda), com um JSON no stdin (`model`, `agent`, `mode`, `session_id`, `session_title`, `context_percent`, `cost`, `cwd`, `git_branch`; o que não se sabe vai a `null`), e mostra a **primeira linha** da saída na barra do compositor (sem ANSI, no máximo 120 caracteres). Tem **2 s** de limite (a árvore de processos é terminada), nunca bloqueia nem atrasa uma volta e só corre em **workspace confiado** — com a definição vazia ou o workspace não confiado, a linha fica escondida. As falhas vão para o canal de saída, nunca para o chat.

### Voz: ditado e leitura em voz alta

- O botão do **microfone** na barra do compositor (e o comando `OpenCode: Ditar por voz`) dita para o compositor com a extensão **VS Code Speech** (`ms-vscode.vscode-speech`): abre um documento temporário, corre a ditado do editor e, quando paras (outro clique, ou 2 s sem texto novo depois de começar a falar; 15 s se não disseres nada), passa o texto para o compositor — **nunca envia sozinho** e nunca substitui o que já lá está. Se a extensão Speech não estiver instalada, aparece um aviso com **Instalar**: a extensão nunca a instala em silêncio, só abre a página dela.
- **Ler em voz alta** numa resposta do assistente lê o texto dessa volta sem os blocos de código (e sem marcas de Markdown, URLs ou HTML), com as vozes do sistema — primeiro uma voz pt-PT, depois outra `pt`, senão a predefinida — e **Parar leitura** interrompe.

### Hooks do ciclo de vida

Podes correr comandos teus em pontos do ciclo de vida do chat, definidos em **`.opencode/chat-hooks.json`** na pasta do projeto (só valem em workspace confiado). O comando `/hooks` mostra o estado, cada hook com a última corrida e abre a configuração (cria o ficheiro a partir de um modelo comentado, sem nenhum hook ativo, quando ele não existe).

Formato (JSON com comentários `//` e `/* */`):

```jsonc
{
  "PreToolUse": [{ "matcher": "bash|edit", "command": "node .opencode/pre-tool.js" }],
  "PostToolUse": [{ "matcher": "bash", "command": "node .opencode/post-tool.js" }],
  "UserPromptSubmit": [{ "command": "node .opencode/prompt.js" }],
  "Stop": [{ "command": "node .opencode/stop.js" }],
  "SessionStart": [{ "command": "node .opencode/session-start.js" }]
}
```

- Cada hook corre na raiz do workspace (no Windows, através do `cmd.exe`), com um JSON no stdin e **30 s** de tempo limite (a árvore de processos é terminada). O payload traz `hook_event_name`, `session_id` e `cwd`, e por evento: `tool_name` e `tool_input` (`PreToolUse`/`PostToolUse`, mais `tool_response` no `PostToolUse`), `prompt` (`UserPromptSubmit`) e `stop_hook_active` (`Stop`). Texto de tool ou de prompt nunca vai na linha de comando — só no stdin.
- **`PreToolUse`**: corre quando o servidor pede uma permissão para uma tool que casa com o `matcher` (expressão regular do nome inteiro, sem caixa; vazio ou `*` casa com tudo; um `matcher` que nomeie `edit`, `write`, `patch`, `multiedit` ou `apply_patch` também casa com pedidos de tipo `edit`). Saída `0` com stdout `{"decision":"allow"}` ou `{"decision":"deny","reason":"…"}` responde automaticamente à permissão (uma vez, nunca “sempre”); qualquer outra saída — código diferente, stdout inválido, timeout — mostra o cartão normal. Com vários hooks, um `deny` ganha; senão, uma falha ou resposta inválida volta a perguntar.
- **`PostToolUse`**: corre quando uma tool ao vivo termina com sucesso (uma vez por chamada). Código de saída diferente de zero mostra um aviso no chat com a última linha do stderr.
- **`UserPromptSubmit`**: corre antes de a mensagem ser entregue. Código **2** bloqueia o envio (nada é enviado nem anulado; a última linha do stderr aparece no chat e o texto volta ao compositor). Código `0`: o stdout (aparado) entra como contexto da mensagem, antes do teu texto e sem aparecer na bolha como se o tivesses escrito. Outros códigos ou timeout: a mensagem segue sem contexto, com aviso.
- **`SessionStart`**: corre uma vez por sessão **nova** (sem mensagens ainda; uma sessão retomada com histórico não o corre), com a primeira mensagem digitada. O stdout junta-se ao contexto dessa mensagem (e fica para a seguinte se esta for bloqueada ou falhar a entrega). Código **2** é só um aviso — nunca bloqueia a mensagem.
- **`Stop`**: corre no fim de cada volta (no primeiro `idle` real). Código **2** reenvia o stderr ao agente como um novo prompt, até **3** vezes seguidas (cada mensagem tua repõe o contador). Não corre quando a volta foi parada ou terminou em erro, e a fila de mensagens vai primeiro.

**Aprovação.** Um hook só corre quando o conteúdo exato de `.opencode/chat-hooks.json` foi aprovado por ti (o hash SHA-256 fica guardado no estado do workspace): o agente pode escrever este ficheiro (por exemplo em “Aceitar edições”) e um projeto clonado pode trazer um. Se o conteúdo mudar (ou ficar inválido) depois de aprovado, os hooks param e aparece uma notificação “A configuração de hooks mudou…” — e, mesmo em **Aceitar edições**, os pedidos de permissão passam a mostrar o cartão normal em vez de serem auto-aprovados, para o agente não poder desligar um hook `deny` editando o ficheiro; **Rever hooks** (e o item “Rever e permitir hooks” do `/hooks`) abre uma confirmação modal com todos os eventos e comandos — só **“Permitir estes hooks”** aprova, e aprova o conteúdo que foi mostrado. A aprovação cobre o ficheiro de configuração, não os scripts que os comandos chamam: lê-os antes de aprovar.

**Limites.** Tools que não precisam de permissão (leitura, `task`, etc.) não têm `PreToolUse` e não podem ser bloqueadas. As tools dos subagentes não correm `PostToolUse` (o `PreToolUse` corre para as permissões deles, na conversa que os lançou). Um ficheiro inválido (JSON avariado, evento desconhecido, entrada sem `command`, `matcher` inválido) desliga **todos** os hooks até ser corrigido — os erros aparecem no `/hooks`. Qualquer dúvida (erro, timeout, JSON inválido, workspace não confiado, configuração por aprovar) cai sempre no comportamento normal: o cartão de permissão ou o envio sem hooks.

### Plugins e importar um plugin do Claude Code

O comando **`/plugins`** no chat (e **`OpenCode: Gerir plugins`**) lista a lista `plugin` do `opencode.json` do projeto, com **Adicionar plugin…** (nome npm, com versão opcional, ou caminho de um ficheiro que tenha de existir) e remoção de cada entrada, sempre com confirmação modal em pt-PT: um plugin corre código dentro do servidor OpenCode. A escrita vai pelo `opencode.json` do projeto (nunca pela config global) e oferece reiniciar o servidor a seguir. Entradas que não são texto (`[nome, opções]` ou outra forma) são mostradas e preservadas tal como estão; remover uma só tira essa entrada. Se só existir `opencode.jsonc` (sem `opencode.json`), nada é alterado: cria o `opencode.json` primeiro.

**Importar plugin do Claude Code…** (item do `/plugins` e comando **`OpenCode: Importar plugin do Claude Code…`**) escolhe uma pasta local com `.claude-plugin/plugin.json` e copia as partes escolhidas para o projeto — nada é descarregado. A pasta é tratada como hostil até prova em contrário: cada ficheiro é validado pelo caminho real (symlink/junction para fora é recusado e listado), com limites de profundidade, número de ficheiros e tamanho. No seletor de vários itens, **nada com hooks ou MCP vem escolhido por defeito**; as linhas de comando de hooks e de servidores MCP vêm visíveis. Antes da primeira escrita, um plano valida todos os destinos (dentro do projeto por caminho real, nomes de ficheiro limpos, dois ficheiros com o mesmo destino = conflito recusado). Destinos que já existem nunca são sobrescritos em silêncio: pergunta uma vez por todos (“Substituir” / “Ignorar”; cancelar ou Esc pára antes de escrever qualquer coisa; a omissão é ignorar).

Conversões: `agents/*.md` → `.opencode/agent/` (a lista `tools` do Claude é uma **lista de permissão**: o mapa escrito desliga tudo o resto — `"*": false` primeiro — para o agente não ganhar mais direitos do que o autor lhe deu; restrições do tipo `Bash(git:*)` não se expressam e deixam o bash desligado com aviso; `mode: subagent`; `model` só fica se existir no catálogo do servidor), `commands/*.md` (com subpastas) → `.opencode/command/`, `skills/<nome>/` → `.opencode/skill/<nome>/` (ficheiros binários incluídos; uma skill é uma unidade: ficheiro recusado ou pasta existente sem substituição explícita salta a skill inteira), servidores MCP de `.mcp.json` → a chave `mcp` do `opencode.json` (`${VAR}` → `{env:VAR}`; `${VAR:-predefinido}` não se exprime e recusa o servidor; valores literais que parecem segredos pedem a mesma confirmação de texto simples do assistente de MCP, só com os nomes), e hooks (aninhados do Claude) → o formato plano de `.opencode/chat-hooks.json`, fundidos com o ficheiro actual. Um modal lista **todos** os comandos que vão correr por causa da importação (servidores MCP locais/remotos, hooks, `!cmd` em comandos e scripts de skills), com as variáveis de ambiente que cada servidor lê; se a lista for longa (mais de 15 linhas ou uma linha acima de 200 caracteres), a lista completa abre primeiro num documento só de leitura e o modal diz isso — nunca cortado em silêncio. Um resumo no fim diz o que foi escrito, ignorado, recusado e falhou, mais todos os avisos.

Notas importantes:

- `${CLAUDE_PLUGIN_ROOT}` em comandos de hooks e de MCP é substituído pelo caminho absoluto da pasta do plugin (com aspas para a shell, quando sai de aspas): **a pasta do plugin tem de ficar onde está**, senão esses comandos apontam para o vazio.
- Os hooks importados **não** são aprovados aqui: aprova-os em `/hooks` (a aprovação cobre o conteúdo exacto do ficheiro). O T62 lê `{"decision": "allow"|"deny"}` no stdout com saída `0` para `PreToolUse`; a saída `2` aí **não bloqueia** como no Claude Code.
- Se o `.opencode/chat-hooks.json` actual tiver comentários, a importação pergunta antes de reescrever (uma reescrita perderia os comentários); se o ficheiro for inválido, a importação pára.
- O workspace tem de estar confiado (`isTrusted`) para adicionar plugins e para importar.

### Limitação conhecida: root único

- O servidor OpenCode arranca com a **primeira pasta** do workspace como projeto e os caminhos relativos resolvem-se contra essa pasta. Num workspace multi-root, os ficheiros dos outros roots podem resolver mal ou não ser encontrados; usa uma pasta única por projeto.

### Limitações conhecidas

- As funcionalidades mais recentes (perguntas laterais, tarefas em execução, variantes de checkpoint, memória e regras, conversas numa worktree, navegador, estilos de saída e voz) estão fundidas e passam os testes unitários e as suites de integração no VS Code, mas **três ainda não foram validadas com uso real**: o download e a execução do Playwright (`@playwright/mcp`), um endpoint real de sugestões de código com chave e modelo teus, e o microfone/áudio.
- Nas conversas numa worktree, o caminho **Juntar ao ramo atual** correu os mesmos comandos git numa sonda, não numa sessão do VS Code; as decorações e as CodeLens do editor não existem nessas conversas (ver "Conversas numa worktree").

## Atalhos e comandos

- `Ctrl+Alt+K` com texto selecionado adiciona a seleção ao chat (`@path#L10-20`).
- `Ctrl+I` no editor abre uma caixa de chat inline: a instrução é enviada com a seleção atual como contexto (ou com o ficheiro inteiro, sem seleção) pelo agente `build`. Durante a volta, "OpenCode: a trabalhar…" aparece na linha onde estavas; quando a primeira edição desta volta bate no ficheiro, a vista rola até ao bloco alterado mais perto do cursor (sem roubar o foco nem reabrir um ficheiro já fechado) e as decorações/CodeLens do editor mostram Manter/Desfazer/Ver diff — o separador de diff já não abre no fim. Se o documento tiver alterações não guardadas, o comando pergunta antes da caixa se queres guardar primeiro ("Guardar e continuar"). O mesmo comando está no menu de contexto do editor ("Chat inline") e na paleta de comandos.
- `Ctrl+I` no terminal (`OpenCode: Pedir comando para o terminal`, `opencodeChat.terminalAsk`): pede um comando ao agente `plan` numa sessão temporária e mostra-o num menu com **Inserir no terminal** (sem executar), **Executar** (confirmação modal com o comando completo) e **Copiar**. Só um comando numa linha é aceite — respostas com várias linhas, prosa ou caracteres de controlo são recusadas.
- `Ctrl+Shift+Alt+L` (`OpenCode: Chat rápido`, `opencodeChat.quickChat`): abre um separador efémero — a sessão criada nele é apagada ao fechar (a barra da conversa diz "Chat rápido: a sessão é apagada ao fechar"). O botão **Manter** torna-o uma conversa normal. Sessões abertas aqui a partir da lista, ramificadas ou retomadas nunca são apagadas.
  - Aviso de conflito: `Ctrl+I` também é o atalho do inline chat do Copilot. O nosso está registado apenas com o editor em foco e sem o inline chat visível (`editorTextFocus && !inlineChatVisible`), por isso não dispara enquanto o do Copilot está aberto — mas com o Copilot desligado, ou sem o inline dele aberto, os dois disputam a mesma tecla; nesse caso usa o comando pelo menu de contexto ou muda um dos atalhos nas Definições do teclado.
- Na lâmpada do editor (`Ctrl+.`): "Corrigir com OpenCode" sobre um diagnóstico envia a mensagem do erro, o ficheiro e as linhas ao agente `build` — com a mesma pré-visualização no editor do chat inline (decorações e salto ao primeiro bloco, sem abrir o diff no fim); com texto selecionado, "Explicar com OpenCode" pergunta sobre a seleção ao agente `plan`. Só aparece em ficheiros do projeto.
- No menu de contexto do editor: "Adicionar seleção", "Adicionar ficheiro" e "Chat inline".
- `OpenCode: Alteração seguinte` (`opencodeChat.nextChange`) e `OpenCode: Alteração anterior` (`opencodeChat.previousChange`) saltam entre os blocos de alteração do agente no editor ativo (ver "Alterações no editor"). **Sem atalho de teclado por omissão**: atribui-lhes um nas Definições do teclado se quiseres.
- `OpenCode: Alternar esforço` (`opencodeChat.cycleEffort`) foca o chat e passa à próxima paragem do esforço do modelo ativo (`Padrão` → variantes → `Padrão`); também está na pílula do esforço da barra do compositor.
- `OpenCode: Abrir chat num separador` (`opencodeChat.openInEditor`) abre uma conversa nova num separador do editor; o mesmo botão está no título do editor. Na sidebar, o botão homónimo move a conversa atual para um separador (a sidebar começa uma sessão nova). **Sem atalho de teclado por omissão**: atribui-lhe um nas Definições do teclado se quiseres.
- `OpenCode: Nova sessão`, `OpenCode: Sessões`, `OpenCode: Adicionar seleção ao chat`, `OpenCode: Adicionar ficheiro ao chat`, `OpenCode: Chat inline`, `OpenCode: Gerar mensagem de commit`, `OpenCode: Reiniciar servidor`, `OpenCode: Ver logs`, `OpenCode: Alteração seguinte`, `OpenCode: Alteração anterior`, `OpenCode: Alternar esforço`, `OpenCode: Abrir chat num separador`, `OpenCode: Ver agentes`.
- `OpenCode: Nova conversa numa worktree`, `OpenCode: Anexar captura de página` e `OpenCode: Ditar por voz` (ver “Conversas numa worktree”, “Navegador (Playwright)” e “Voz: ditado e leitura em voz alta”).
- `/hooks` no chat: painel dos hooks do ciclo de vida (aprovação, última corrida de cada um, erros) com **Abrir configuração** e **Rever e permitir hooks** (ver “Hooks do ciclo de vida”).
- `/plugins` no chat: lista, adiciona e remove plugins do projeto; **`OpenCode: Gerir plugins`** e **`OpenCode: Importar plugin do Claude Code…`** na paleta (ver “Plugins e importar um plugin do Claude Code”).

## Definições

- `opencodeChat.binaryPath` (predefinido: `opencode`; âmbito de máquina): caminho do executável do OpenCode CLI v1 (1.19.x).
- `opencodeChat.port` (`4096`): porta do `opencode serve` (só em `127.0.0.1`).
- `opencodeChat.providerID` (`opencode-go`): provider do OpenCode para os modelos.
- `opencodeChat.models`: modelos no seletor, no formato `provider/modelo`; só filtra e ordena a lista vinda dos providers configurados no OpenCode. Sem definição tua, aparecem todos os modelos dos providers.
- `opencodeChat.defaultAgent` (`build`): agente predefinido — `build` (edita) ou `plan` (só planeia).
- `opencodeChat.commitModel` (`gateway/muse-ember`): modelo (provider/modelo) da sessão temporária que gera a mensagem de commit no SCM.
- `opencodeChat.implicitContext` (`true`): sugere o ficheiro ativo (ou a seleção, que o substitui) como chip esbatido no chat; desliga esta sugestão.
- `opencodeChat.tracesPort` (`4310`): porta do servidor agent-traces em `127.0.0.1`, aberto pelo botão **Agentes**.
- `opencodeChat.tracesPath` (`C:\Users\example\agent-traces`): pasta do projeto agent-traces; o botão **Agentes** arranca dali o servidor (`node src/server/main.ts`) quando ele não está de pé. Ajusta-o à pasta do teu checkout.
- `opencodeChat.notifyOnFinish` (`true`): notificação `Concluído: <título>` quando uma conversa que não está visível acaba uma volta (ver "Tarefas em execução").
- `opencodeChat.statusLine.command` (vazio): comando da linha de estado personalizada, corrido no fim de cada volta com um JSON no stdin; 2 s de limite e só em workspace confiado (ver "Estilos de saída e linha de estado").
- `opencodeChat.completions.enabled` (`false`, âmbito de máquina): sugestões de código inline. `baseURL` vazio usa o do provider do modelo do chat (com consentimento único por origem); `model` é o modelo rápido; `debounceMs`/`maxTokens` afinam o pedido; `markdown` permite markdown; `nextEdit` liga a próxima edição; `disabledLanguages` lista linguagens sem sugestões.

## Desenvolvimento

```powershell
npm install
npm run typecheck
npm run build
npm test             # testes unitários (node:test)
npm run test:e2e     # e2e com o OpenCode real (precisa de OPENCODE_E2E_MODEL e do proxy a correr)
npm run package      # gera opencode-chat-<versão>.vsix (vsce já vem das devDependencies)
code --install-extension .\opencode-chat-<versão>.vsix --force
```

## Estrutura

- `src/extension.ts`: ativação e comandos.
- `src/server.ts`: processo `opencode serve`.
- `src/opencodeClient.ts`: ligação ao SDK (sessões, prompt, permissões, eventos).
- `src/chatView.ts`: webview e o estado do chat.
- `src/traces.ts`: servidor da página agent-traces do botão **Agentes** (T44; URL/porta em `src/core/agentsView.ts`).
- `src/editorDecorations.ts`: decorações e CodeLens das alterações do agente no editor.
- `src/context.ts`: seleção e ficheiro do editor.
- `src/protocol.ts` e `src/bridgeTypes.ts`: contratos entre as partes.
- `src/core/`: lógica pura e testável (sem imports de `vscode`), incluindo a barra do compositor (`composerBar.ts`), o esforço por modelo (`effort.ts`), as tools compactas (`toolSummary.ts`), os diffs inline (`inlineDiff.ts`), o mapeamento de blocos no editor (`editorChanges.ts`) e a lista do `/tools` (`toolsList.ts`).
- `media/chat.js` e `media/chat.css`: interface do chat.
- `test/unit/`: testes unitários; `test/e2e/` e `test/integration/`: testes com OpenCode/VS Code reais.
