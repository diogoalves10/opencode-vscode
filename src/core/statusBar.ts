/**
 * Texto da barra de estado (T26), puro e testável: o `extension.ts` só aplica
 * `text`/`tooltip` ao `StatusBarItem` e aponta o clique para focar o chat; quem
 * sabe o estado do servidor e o modelo activo é o `ChatViewProvider`.
 */

/** Estado do servidor OpenCode como a barra o mostra, do ponto de vista da extensão. */
export type ServerActivity = "off" | "starting" | "ready" | "busy" | "reconnecting" | "error"

/** Fotografia para a barra: actividade do servidor + modelo do seletor, se conhecido. */
export interface StatusBarSnapshot {
  activity: ServerActivity
  modelID?: string
  // T73: real model behind the active alias, when known (tooltip only;
  // the bar text stays short).
  aliasModel?: string
}

/** Texto curto da barra; o modelo activo entra quando pronto/a trabalhar e é conhecido. */
export function statusBarText(snapshot: StatusBarSnapshot): string {
  const model = snapshot.modelID?.trim()
  switch (snapshot.activity) {
    case "starting":
      return "$(loading~spin) OpenCode: a arrancar…"
    case "ready":
      return model ? `$(check) OpenCode · ${model}` : "$(check) OpenCode"
    case "busy":
      return model ? `$(sync~spin) OpenCode: a trabalhar · ${model}` : "$(sync~spin) OpenCode: a trabalhar"
    case "reconnecting":
      return "$(loading~spin) OpenCode: a reconectar…"
    case "error":
      return "$(error) OpenCode: erro"
    case "off":
      return "$(circle-outline) OpenCode: desligado"
  }
}

/** Tooltip da barra: estado, modelo activo e o que o clique faz. */
export function statusBarTooltip(snapshot: StatusBarSnapshot): string {
  const model = snapshot.modelID?.trim()
  const lines = [
    snapshot.activity === "ready"
      ? "OpenCode: servidor pronto"
      : snapshot.activity === "busy"
        ? "OpenCode: servidor a trabalhar"
        : snapshot.activity === "starting"
          ? "OpenCode: servidor a arrancar…"
          : snapshot.activity === "reconnecting"
            ? "OpenCode: ligação perdida, a reconectar…"
            : snapshot.activity === "error"
              ? "OpenCode: erro (ver o chat ou reiniciar o servidor)"
              : "OpenCode: servidor desligado",
  ]
  if (model) {
    const behind = snapshot.aliasModel?.trim()
    lines.push(behind ? `Modelo: ${model} → ${behind}` : `Modelo: ${model}`)
  }
  lines.push("Clica para focar o chat do OpenCode.")
  return lines.join("\n")
}
