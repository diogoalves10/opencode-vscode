/**
 * Lógica pura de parsing de modelos (sem imports de `vscode`, testável em Node).
 */

/**
 * Divide `"provider/modelo"` (ex.: `"gateway/executor"`) em provider e modelo.
 * Sem `"/"` (ou com `"/"` na primeira posição), usa `fallbackProviderID` como
 * provider e a string completa como modelo — o mesmo comportamento que estava
 * em `ChatViewProvider.send`.
 */
export function parseModelID(
  modelID: string,
  fallbackProviderID: string,
): { providerID: string; modelID: string } {
  const slash = modelID.indexOf("/")
  return slash > 0
    ? { providerID: modelID.slice(0, slash), modelID: modelID.slice(slash + 1) }
    : { providerID: fallbackProviderID, modelID }
}

