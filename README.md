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
  - A barra de estado mostra o estado do servidor e o modelo activo; um clique foca o chat.
- O provider `gateway` está definido em `~/.config/opencode/opencode.jsonc`. A key é lida de `llm-gateway\.gateway-key`.
- O agente é `build` (edita ficheiros) ou `plan` (só planeia).

## Atalhos e comandos

- `Ctrl+Alt+K` com texto selecionado adiciona a seleção ao chat (`@path#L10-20`).
- `Ctrl+I` no editor abre uma caixa de chat inline: a instrução é enviada com a seleção atual como contexto (ou com o ficheiro inteiro, sem seleção) pelo agente `build` e, no fim, abre o diff do ficheiro alterado. O mesmo comando está no menu de contexto do editor ("Chat inline") e na paleta de comandos.
  - Aviso de conflito: `Ctrl+I` também é o atalho do inline chat do Copilot. O nosso está registado apenas com o editor em foco e sem o inline chat visível (`editorTextFocus && !inlineChatVisible`), por isso não dispara enquanto o do Copilot está aberto — mas com o Copilot desligado, ou sem o inline dele aberto, os dois disputam a mesma tecla; nesse caso usa o comando pelo menu de contexto ou muda um dos atalhos nas Definições do teclado.
- Na lâmpada do editor (`Ctrl+.`): "Corrigir com OpenCode" sobre um diagnóstico envia a mensagem do erro, o ficheiro e as linhas ao agente `build` — e abre o diff do ficheiro no fim, como no inline; com texto selecionado, "Explicar com OpenCode" pergunta sobre a seleção ao agente `plan`. Só aparece em ficheiros do projeto.
- No menu de contexto do editor: "Adicionar seleção", "Adicionar ficheiro" e "Chat inline".
- `OpenCode: Nova sessão`, `OpenCode: Reiniciar servidor`, `OpenCode: Ver logs`.

## Desenvolvimento

```powershell
npm install
npm run typecheck
npm run build
npm run package      # gera opencode-chat-<versão>.vsix
code --install-extension .\opencode-chat-<versão>.vsix --force
```

## Estrutura

- `src/extension.ts`: ativação e comandos.
- `src/server.ts`: processo `opencode serve`.
- `src/opencodeClient.ts`: ligação ao SDK (sessões, prompt, permissões, eventos).
- `src/chatView.ts`: webview e o estado do chat.
- `src/context.ts`: seleção e ficheiro do editor.
- `src/protocol.ts` e `src/bridgeTypes.ts`: contratos entre as partes.
- `media/chat.js` e `media/chat.css`: interface do chat.
