# AGENTS.md: instruções para agentes que trabalham nesta extensão

Lido pelo Claude Code (via `CLAUDE.md`) e pelo OpenCode. Vale para qualquer worker do harness.

## O que é

Extensão VS Code privada, "OpenCode Chat". É um painel de chat na sidebar que controla o OpenCode CLI **1.19.6** (`opencode serve`) através do SDK `@opencode-ai/sdk@1.19.6` (API **v1**). O objetivo da v0.3 está em `docs/PLAN.md`: uma ferramenta próxima do Claude Code e do GitHub Copilot Chat.

## Comandos

```powershell
npm run typecheck   # tsc --noEmit (strict)
npm run build       # esbuild -> dist/extension.js
npm test            # testes unitários (node:test), quando existirem
npm run package     # vsix (typecheck + build + vsce)
```

As gates do harness correm `typecheck`, `build` e `test`. Uma tarefa só está feita se as três passarem.

## Arquitetura

| Ficheiro | Papel |
|---|---|
| `src/extension.ts` | ativação, registo de comandos |
| `src/server.ts` | processo `opencode serve` (porta 4096, basic auth com senha aleatória) |
| `src/opencodeClient.ts` | `OpencodeBridge`: SDK v1, SSE com reconexão, conversão de eventos para a UI |
| `src/chatView.ts` | `ChatViewProvider`: webview, estado da sessão, ações |
| `src/context.ts` | seleção e ficheiro do editor como chips |
| `src/protocol.ts` | **contrato webview <-> extensão** (fonte única de verdade) |
| `src/bridgeTypes.ts` | **contrato bridge <-> view** |
| `media/chat.js`, `media/chat.css` | UI do webview, JS puro sem dependências |

## Regras

1. **Contratos primeiro.** Uma mensagem nova entre webview e extensão é acrescentada a `src/protocol.ts` e tratada dos dois lados na mesma tarefa. O `media/chat.js` não tem tipos: os nomes dos campos têm de bater exatamente.
2. **SDK v1 apenas.** Importa de `@opencode-ai/sdk`, nunca de `@opencode-ai/sdk/v2`. Antes de usar um endpoint, confirma-o em `node_modules/@opencode-ai/sdk/dist/gen/sdk.gen.d.ts`. Não inventes campos: lê `types.gen.d.ts`.
3. **Lógica pura fora do `vscode`.** O código testável vive em `src/core/` e não importa `vscode`. Os testes ficam em `test/unit/*.test.ts` e correm com `node --test` (Node 24, TypeScript sem compilação).
4. **Webview seguro.** A CSP é `script-src 'nonce-…'`: nada de `innerHTML` com texto não escapado, nada de scripts inline, nada de recursos remotos. Links externos abrem-se pela extensão (`vscode.env.openExternal`), e só `http`/`https`.
5. **Caminhos.** Um ficheiro só abre ou é editado se estiver dentro de uma pasta do workspace (ver `openFile` em `chatView.ts`).
6. **Texto da UI em português de Portugal.** Os ficheiros são UTF-8 sem BOM. Não uses PowerShell `ConvertTo-Json`/`Set-Content` para editar JSON: estraga os acentos.
7. **Dependências.** Não acrescentes dependências de runtime. As de desenvolvimento só com a tarefa a pedi-las.
8. **Âmbito.** Faz só a tarefa pedida. Se encontrares outro bug, regista-o no relatório e não o corrijas.
9. **Git.** Não faças commit, push, nem `git checkout`/`reset`. O orquestrador trata disso.
10. **Segredos.** Não leias nem copies `.env`, `.gateway-key` ou `~/.claude/settings.json`.

## Relatório no fim de cada tarefa

Escreve `harness/runs/<ID>.md` com:
- o que mudou (ficheiros e porquê, numa linha cada);
- o resultado de `npm run typecheck`, `npm run build` e `npm test`;
- o que ficou por fazer ou não verificado;
- bugs encontrados fora do âmbito.
