# Changelog

Todas as versões relevantes da extensão OpenCode Chat. Datas em formato ISO.

## [Unreleased]

- Seletor de modelo por capacidade: abaixo dos aliases, os modelos de todos os providers aparecem do mais forte para o mais fraco, com o índice da Artificial Analysis ao lado. Os que não têm índice ficam em "Sem avaliação", por provider.
- Seletor de modelo por finalidade: os aliases do proxy aparecem primeiro, com o modelo real atrás de cada um (`agora: …`), e a pílula do modelo e a barra de estado mostram-no também. Os dados `agora:` só existem quando o proxy responde a `/model-proxy/aliases`; sem essa resposta, o seletor mantém os grupos sem `agora:`.
- Subagentes: uma tool do subagente que falha mostra agora o motivo ("⎿ erro: …") na lista de tools, com o texto completo no tooltip, em vez de só "erro".
- Plugins: `/plugins` lista, adiciona e remove os plugins do `opencode.json` do projeto. "Importar plugin do Claude Code…" copia agentes, comandos, skills, servidores MCP e hooks de uma pasta local: mostra antes os comandos que vão correr, nunca substitui um ficheiro sem perguntar, e os hooks só correm depois de aprovados em `/hooks`.
- Modo Automático (no seletor de modos): cada pedido passa por uma lista de recusa e depois por um classificador sem ferramentas; só um "allow" claro aprova, uma vez, e fica uma linha no chat. Qualquer dúvida mostra o cartão normal.
- Permissões do projeto: "Sempre neste projeto" no cartão e o editor `/permissions` guardam regras no `opencode.json`, e avisam antes de tirar o efeito a uma regra `deny`.
- Alterações da sessão: "Ver todas" abre todos os ficheiros num só editor multi-diff; cada ficheiro tem uma caixa "Revisto", que cai se o agente o voltar a mudar, e os testes ficam agrupados no fim.
- Comentários nos diffs: comenta linhas num diff aberto pelo chat e envia tudo ao agente num só pedido com "Enviar comentários (N)". A linha acompanha o texto se o ficheiro mudar entretanto.
- Sugestões de código no editor (desligadas por omissão): texto fantasma enquanto escreves, com um modelo rápido e um endpoint à tua escolha. `Tab` aceita; a chave fica só no cofre do VS Code e só vai para a origem desse endpoint. Ficheiros sensíveis nunca são enviados.
- Próxima edição (opcional): depois de uma edição, uma seta na margem mostra a mudança seguinte provável; `Tab` salta e aplica, `Esc` dispensa.
- Chat inline no editor: o pedido do `Ctrl+I` mostra "OpenCode: a trabalhar…" na linha do cursor e revela o bloco alterado quando a edição chega, em vez de abrir um separador de diff no fim. Com alterações por guardar, pergunta antes de enviar.
- Comandos no terminal: `Ctrl+I` com o foco no terminal pede um comando em linguagem natural e deixa inseri-lo, executá-lo (com confirmação) ou copiá-lo.
- Chat rápido: `Ctrl+Shift+Alt+L` abre uma conversa num separador cuja sessão é apagada ao fechar, salvo se clicares em "Manter".
- Voz: o botão do microfone dita para o compositor com a extensão VS Code Speech (só é instalada se quiseres) e nunca envia sozinho; "Ler em voz alta" lê uma resposta, sem os blocos de código, com as vozes do sistema.
- Navegador: preset "Navegador (Playwright)" em `/mcp` (confirma antes de gravar; nada é descarregado sem aceitares), `@browser` e `@browser:<URL>` para o agente abrir uma página, e o comando "OpenCode: Anexar captura de página", que junta a captura como imagem.
- Hooks: `.opencode/chat-hooks.json` corre comandos teus em `PreToolUse`, `PostToolUse`, `UserPromptSubmit`, `Stop` e `SessionStart`. Só correm num workspace confiado e depois de aprovares o conteúdo exato do ficheiro em `/hooks`; se ele mudar, os pedidos de permissão voltam a mostrar o cartão. Uma resposta inválida, um erro ou 30 s sem resposta nunca aprovam nada.
- Memória e regras: `/memory` mostra os ficheiros de instruções do projeto e cria regras. Uma mensagem começada por `#` guarda uma nota no `AGENTS.md` ou em `.opencode/rules/notes.md`, sem a enviar ao agente. As regras de `.opencode/rules/*.md` (`paths:`) e `.github/instructions/*.instructions.md` (`applyTo:`) só vão com a mensagem quando o contexto casa com os globs, uma vez por sessão.
- Estilos de saída: `/output-style` escolhe Padrão, Conciso, Explicativo, Aprendizagem ou um estilo de `.opencode/styles/*.md`, guardado por conversa e visível na barra do compositor.
- Linha de estado: `opencodeChat.statusLine.command` corre um comando no fim de cada volta, com os dados da conversa em JSON no stdin, e mostra a primeira linha na barra do compositor.
- Voltar a um ponto com escolha: "Código e conversa", "Só a conversa" (ramo a partir daí, ficheiros intactos), "Só o código" (desfaz as alterações de ficheiros dessa mensagem em diante, com confirmação que lista os ficheiros e sem tocar no que foi editado à mão) e "Resumir a partir daqui".
- Conversas numa worktree: "OpenCode: Nova conversa numa worktree" cria um ramo e uma worktree, arranca um servidor próprio e abre a conversa num separador. Ao fechar a última conversa pergunta se junta o ramo, mantém ou apaga a worktree (pede segunda confirmação com alterações por commitar). As alterações dessas conversas não aparecem marcadas no editor.
- Perguntas laterais: `/btw <pergunta>` responde num cartão acima do compositor, com o agente plan e sem entrar na conversa (funciona com o agente a trabalhar). Selecionar texto numa resposta mostra "Perguntar sobre isto". A sessão temporária é apagada ao fechar o cartão e não aparece na lista de sessões.
- Tarefas em execução: `/tasks` e a pílula "N tarefas" listam os subagentes e comandos bash a correr, com o tempo decorrido; "Parar" num subagente pára só esse subagente (a volta principal continua). Uma conversa que não está visível avisa "Concluído: <título>" ao acabar (`opencodeChat.notifyOnFinish`).
- Enviar com o agente a trabalhar: além de pôr na fila, "Orientar" (Ctrl+Enter) entrega a mensagem a meio da volta e "Parar e enviar" (Ctrl+Shift+Enter) pára a volta e envia já; a fila continua depois. Cada item da fila tem "Enviar agora" e "Editar" e pode ser arrastado para outra posição.
- Revisão do plano: no modo Plan, o plano abre como documento Markdown editável (`/review-plan`). "Implementar" usa o texto editado e repõe o modo de permissão anterior; "Enviar feedback" manda as alterações e os comentários; "Rejeitar" fecha a revisão.
- Organização das sessões: fixar, arquivar e procurar na lista. As sessões para lá de `opencodeChat.maxSessions` passam a ser arquivadas em vez de apagadas (`opencodeChat.sessionRetention: "delete"` repõe o comportamento antigo) e `opencodeChat.autoArchiveDays` arquiva as inativas.
- Mais contexto no `@`: pastas (até 50 ficheiros e 200 KB), símbolos do projeto, `@terminal`, `@problemas` e `@url:`.
- Agentes personalizados: pílula `Agente:` na barra do compositor para escolher qualquer agente primário do OpenCode (guardado por conversa), comando `/agents` com todos os agentes configurados e "Criar agente…" para `.opencode/agent/<nome>.md`. `opencodeChat.defaultAgent` passa a aceitar qualquer nome. Os subagentes do projeto também ficam sem a tool `question`.
- Servidores MCP: `/mcp` e o comando `OpenCode: Gerir servidores MCP` mostram o estado de cada servidor e permitem ligar, desligar, autenticar e adicionar (só nesta sessão do servidor ou no `opencode.json` do projeto). Uma pílula avisa quando algum falhou ou precisa de autenticação.
- Editar e reenviar: "Editar" numa mensagem anterior repõe conversa e ficheiros desse ponto e envia o texto corrigido.
- Ramificar (`/fork`, "Ramificar aqui") e mudar o nome das sessões (`/rename`); modo shell com `!`; procura na conversa com Ctrl+F; copiar, exportar (`/copy`, `/export`) e marcar respostas (`/bookmarks`).
- Correção: numa barra lateral estreita a barra do compositor passava da largura e escondia o botão Enviar; agora quebra para uma segunda linha.
- Imagens no chat: colar (Ctrl+V) ou largar até 5 imagens PNG, JPEG, GIF ou WebP (5 MB cada). Aparecem como miniatura por cima do input e na mensagem enviada, também ao reabrir a sessão, e uma mensagem pode levar só imagens. Anexar uma imagem do projeto com `@` envia-a como imagem. O OpenCode ignora as imagens dos modelos que não declaram `modalities.input` com `image`; nesses o chat avisa antes do envio.

- Perguntas do agente (tool `question` do OpenCode): o agente ficava parado para sempre num passo porque a pergunta nunca aparecia no chat. Agora aparece um cartão como no Claude Code e no Copilot: opções clicáveis (teclas 1–9), "Outra resposta" escrita, escolha múltipla, um separador por pergunta, Enviar e Ignorar (Esc). Uma pergunta de escolha única envia-se com um clique; escrever no compositor responde a uma pergunta aberta. Repõe as perguntas pendentes ao reabrir a vista ou reconectar e avisa com uma notificação quando o chat não está visível (também com a barra lateral fechada). Depois de respondida, o cartão fica no histórico como resumo e a linha da tool mostra o cabeçalho da pergunta.
- Subagentes como no Claude Code: nunca perguntam ao utilizador. O servidor arranca com a tool `question` negada aos subagentes `general` e `explore` (mesmo que a config do projeto a permita) e uma pergunta de outro subagente é recusada sem cartão; o subagente devolve o relatório e é o agente principal quem pergunta. Os pedidos de permissão dos subagentes continuam a aparecer na conversa, com o nome do subagente.

- Correção: o botão "Agentes" abria um separador do Browser vazio no VS Code com o Browser integrado (1.150). A extensão passa a usar `simpleBrowser.api.open`, que entrega o URL do agent-traces em texto ao novo Browser e continua a funcionar com o Simple Browser antigo.

- Correção: os pedidos de permissão dos subagentes (sessões filhas da tool `task`) eram descartados e o subagente ficava parado para sempre (ex.: leituras fora do workspace, `external_directory`). Agora chegam à conversa que os lançou, com o nome do subagente, e os subagentes herdam as permissões da conversa: o modo atual e cada "Permitir sempre" para o mesmo tipo e padrões.
- Limite de sessões: só ficam guardadas as últimas 5 do projeto (nova definição `opencodeChat.maxSessions`, `0` desliga). As mais antigas saem da lista ao criar ou retomar uma sessão; as abertas numa conversa ficam sempre. A lista de Sessões mostra no máximo esse número.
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
