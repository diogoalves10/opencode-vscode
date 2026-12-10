# Changelog

Todas as versões relevantes da extensão OpenCode Chat. Datas em formato ISO.

## [Unreleased]

- Correção: os pedidos de permissão dos subagentes (sessões filhas da tool `task`) eram descartados e o subagente ficava parado para sempre (ex.: leituras fora do workspace, `external_directory`). Agora chegam à conversa que os lançou, com o nome do subagente, e os subagentes herdam as permissões da conversa: o modo atual e cada "Permitir sempre" para o mesmo tipo e padrões.
- Limite de sessões: só ficam guardadas as últimas 5 do projeto (nova definição `opencodeChat.maxSessions`, `0` desliga). As mais antigas são apagadas no servidor ao criar ou retomar uma sessão; as abertas numa conversa ficam sempre. A lista de Sessões mostra no máximo esse número.
- Novo comando local `/skills`: lista no chat, num bloco colapsável como o do `/tools`, as skills carregadas pelo servidor (`GET /skill`), com origem (projeto, global ou incorporada), descrição e ficheiro.
- Barra do compositor: as pílulas mostram o que são (`Modelo:`, `Esforço:`, `Modo:`; escondidos abaixo de 470px) e o esforço deixa o `⚡`. A pílula do modo abre um menu para escolher o modo em vez de alternar a cada clique; o `Shift+Tab` continua a alternar.

## [0.5.0] - 2026-12-10

- Botão de esforço na barra do compositor: pílula `⚡ <variante>` (ou `Padrão`) logo a seguir à do modelo, escondida quando o modelo não declara `variants`; menu com `Padrão` primeiro e as variantes pela escala conhecida (`none` … `max`), escolha guardada por modelo e variante mostrada no total de cada turno. Novo comando local `/effort` e comando `opencodeChat.cycleEffort`, sem atalho de teclado por omissão. O README passa a mostrar como declarar `variants` (ex.: `reasoningEffort`) para providers personalizados no `opencode.jsonc`.
- Chat num separador do editor, ao estilo Claude Code: o botão no título do editor e o comando `opencodeChat.openInEditor` abrem uma conversa nova em separador; o botão no título da sidebar move a conversa atual para um separador (a sidebar começa uma sessão nova). Cada separador é uma conversa independente (sessão, estado do compositor, fila, permissões e alterações próprias) sobre o mesmo servidor, com os eventos encaminhados por sessão; os separadores sobrevivem a um reload da janela e fechar um separador deixa as permissões pendentes por responder no servidor.

## [0.4.0] - 2026-12-10

- Tools compactas ao estilo Claude Code: uma linha por tool (estado, verbo e argumento curto), resumo `⎿` de uma linha, tools de leitura agrupadas, linha `Task` compacta e um único total de tokens/custo por turno.
- Novo comando `/tools`: lista local, no chat, as ferramentas do modelo e agente ativos, com o efeito das permissões (livre, automática, pergunta, negada, depende do comando) segundo o modo, o agente e a configuração `permission` do servidor.
- Diffs inline no chat ao estilo Copilot: bloco de diff na tool de edição (Ver diff, Manter, Desfazer, Mostrar tudo) e barra recolhível `N ficheiros alterados +A −D` com Manter tudo / Desfazer tudo, a substituir o painel de alterações anterior.
- Alterações no editor ao estilo Copilot: linhas adicionadas com fundo e marca na régua, linhas removidas na margem com o texto antigo no hover, e CodeLens Manter | Desfazer | Ver diff no topo do ficheiro e por bloco — com ou sem git.
- Comandos `opencodeChat.nextChange` / `opencodeChat.previousChange` para navegar entre alterações, sem atalho de teclado por omissão.

## [0.3.0] - 2026-12-09

- Sessões persistidas (retomar e apagar), comandos de barra `/` e menções `@` com autocomplete.
- Lista de tarefas ao vivo, modos de permissão (Perguntar, Aceitar edições, Plan), contexto/custo no cabeçalho, subagentes visíveis, checkpoints com refazer e fila de mensagens.
- Revisão de alterações da sessão (Ver diff, Manter, Desfazer), contexto implícito do ficheiro ativo, chat inline com `Ctrl+I` e code actions "Corrigir com OpenCode" / "Explicar com OpenCode".
- Ações nos blocos de código (Copiar, Inserir no cursor, Aplicar ao ficheiro, Correr no terminal) e geração de mensagem de commit na vista Source Control.
- Modelos dinâmicos a partir dos providers configurados, barra de estado do servidor/modelo e barra do compositor ao estilo Claude Code.
- Correções de permissões no formato real do servidor, de quota/limite por minuto, de permissões pendentes ao recriar o webview e de segurança de caminhos; testes unitários, e2e com o servidor real isolado em pasta temporária, e integração no VS Code.
