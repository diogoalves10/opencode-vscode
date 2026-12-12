import assert from "node:assert/strict"
import { test } from "node:test"
import {
  combinePreToolUseDecisions,
  decidePermissionAfterHook,
  escapeCommandForDisplay,
  HOOK_REVIEW_LINE_MAX,
  interpretStopHook,
  interpretSubmitHooks,
  isHooksChanged,
  isValidMatcher,
  isBlockingRun,
  lastStderrLine,
  matcherMatches,
  maySubmissionGoOut,
  nextStopCount,
  parseHookDecision,
  parseHooksConfig,
  preToolUseMatches,
  stopHookPrompt,
  stopLoopAllows,
  stripJsonComments,
} from "../../src/core/hooks.ts"

test("stripJsonComments removes line comments but keeps // in strings", () => {
  const out = stripJsonComments('{"a": "http://x"} // note\n{"b":1}')
  assert.equal(out, '{"a": "http://x"} \n{"b":1}')
})

test("stripJsonComments removes block comments", () => {
  assert.equal(stripJsonComments('{"a": /* x */ 1}'), '{"a":   1}')
})

test("parseHooksConfig parses comments and entries", () => {
  const text = `// hooks
{
  /* PreToolUse */
  "PreToolUse": [{ "matcher": "bash|edit", "command": "node hook.js" }],
  "Stop": [{ "command": "echo stop" }]
}`
  const r = parseHooksConfig(text)
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.deepEqual(r.hooks.PreToolUse, [{ matcher: "bash|edit", command: "node hook.js" }])
  assert.deepEqual(r.hooks.Stop, [{ command: "echo stop" }])
  assert.deepEqual(r.hooks.PostToolUse, [])
})

test("parseHooksConfig: invalid JSON is an error", () => {
  const r = parseHooksConfig("{ not json")
  assert.equal(r.ok, false)
  if (r.ok) return
  assert.match(r.errors[0], /Configuração de hooks inválida/)
})

test("parseHooksConfig: non-object root is an error", () => {
  const r = parseHooksConfig("[1,2]")
  assert.equal(r.ok, false)
})

test("parseHooksConfig: unknown event is an error", () => {
  const r = parseHooksConfig('{"Bogus": [{"command":"x"}]}')
  assert.equal(r.ok, false)
  if (r.ok) return
  assert.match(r.errors.join(" "), /Evento desconhecido "Bogus"/)
})

test("parseHooksConfig: entry without command is an error", () => {
  const r = parseHooksConfig('{"PreToolUse": [{"matcher":"bash"}]}')
  assert.equal(r.ok, false)
  if (r.ok) return
  assert.match(r.errors.join(" "), /PreToolUse #1.*command/)
})

test("parseHooksConfig: empty command is an error", () => {
  const r = parseHooksConfig('{"PreToolUse": [{"command":"  "}]}')
  assert.equal(r.ok, false)
})

test("parseHooksConfig: non-array event is an error", () => {
  const r = parseHooksConfig('{"PreToolUse": {"command":"x"}}')
  assert.equal(r.ok, false)
  if (r.ok) return
  assert.match(r.errors.join(" "), /PreToolUse.*lista/)
})

test("parseHooksConfig: invalid regex matcher is an error", () => {
  const r = parseHooksConfig('{"PreToolUse": [{"matcher":"(","command":"x"}]}')
  assert.equal(r.ok, false)
  if (r.ok) return
  assert.match(r.errors.join(" "), /matcher.*inválida/)
})

test("parseHooksConfig: one invalid entry invalidates the whole file", () => {
  const r = parseHooksConfig('{"PreToolUse": [{"command":"x"}], "Stop": [{}]}')
  assert.equal(r.ok, false)
})

test("matcher: missing, empty and * match all", () => {
  assert.equal(matcherMatches(undefined, "bash"), true)
  assert.equal(matcherMatches("", "bash"), true)
  assert.equal(matcherMatches("*", "bash"), true)
})

test("matcher: whole-name, case-insensitive", () => {
  assert.equal(matcherMatches("bash", "Bash"), true)
  assert.equal(matcherMatches("bash", "bashful"), false)
  assert.equal(matcherMatches("bash|edit", "edit"), true)
  assert.equal(matcherMatches("bash|edit", "write"), false)
})

test("matcher: invalid regex is not valid and never matches", () => {
  assert.equal(isValidMatcher("("), false)
  assert.equal(matcherMatches("(", "bash"), false)
})

test("matcher: valid regexes", () => {
  assert.equal(isValidMatcher("bash"), true)
  assert.equal(isValidMatcher("*"), true)
  assert.equal(isValidMatcher(""), true)
})

test("preToolUseMatches: matcher naming an edit tool matches permission type edit", () => {
  for (const name of ["write", "patch", "multiedit", "apply_patch", "edit"]) {
    assert.equal(preToolUseMatches({ matcher: name, command: "x" }, { permissionType: "edit" }), true, name)
  }
})

test("preToolUseMatches: matcher edit matches an edit tool name", () => {
  assert.equal(preToolUseMatches({ matcher: "edit", command: "x" }, { toolName: "write" }), true)
})

test("preToolUseMatches: unrelated names do not match", () => {
  assert.equal(preToolUseMatches({ matcher: "bash", command: "x" }, { permissionType: "edit" }), false)
  assert.equal(preToolUseMatches({ matcher: "bash", command: "x" }, { toolName: "read" }), false)
})

test("preToolUseMatches: no matcher matches everything", () => {
  assert.equal(preToolUseMatches({ command: "x" }, { permissionType: "bash" }), true)
  assert.equal(preToolUseMatches({ matcher: "*", command: "x" }, {}), true)
})

test("parseHookDecision: empty stdout is no opinion", () => {
  assert.equal(parseHookDecision("").kind, "none")
  assert.equal(parseHookDecision("  \n").kind, "none")
})

test("parseHookDecision: allow and deny with reason", () => {
  assert.deepEqual(parseHookDecision('{"decision":"allow"}'), { kind: "allow" })
  assert.deepEqual(parseHookDecision('{"decision":"deny","reason":"não"}'), { kind: "deny", reason: "não" })
})

test("parseHookDecision: everything else is invalid", () => {
  assert.equal(parseHookDecision("ok").kind, "invalid")
  assert.equal(parseHookDecision('{"decision":"maybe"}').kind, "invalid")
  assert.equal(parseHookDecision('{"decision":"allow"} extra').kind, "invalid")
  assert.equal(parseHookDecision('["allow"]').kind, "invalid")
  assert.equal(parseHookDecision('{"decision": 1}').kind, "invalid")
})

test("combine: deny wins over allow and invalid", () => {
  const v = combinePreToolUseDecisions([
    { exitCode: 0, stdout: '{"decision":"allow"}' },
    { exitCode: 0, stdout: "junk" },
    { exitCode: 0, stdout: '{"decision":"deny","reason":"bloqueado"}' },
  ])
  assert.deepEqual(v, { kind: "deny", reason: "bloqueado" })
})

test("combine: invalid beats allow", () => {
  const v = combinePreToolUseDecisions([
    { exitCode: 0, stdout: '{"decision":"allow"}' },
    { exitCode: 0, stdout: "junk" },
  ])
  assert.deepEqual(v, { kind: "ask" })
})

test("combine: failed and timed out ask", () => {
  assert.deepEqual(combinePreToolUseDecisions([{ exitCode: 0, stdout: '{"decision":"allow"}', failed: true }]), { kind: "ask" })
  assert.deepEqual(combinePreToolUseDecisions([{ exitCode: 0, stdout: '{"decision":"allow"}', timedOut: true }]), { kind: "ask" })
})

test("combine: non-zero exit asks", () => {
  assert.deepEqual(combinePreToolUseDecisions([{ exitCode: 2, stdout: '{"decision":"allow"}' }]), { kind: "ask" })
})

test("combine: at least one allow allows", () => {
  const v = combinePreToolUseDecisions([
    { exitCode: 0, stdout: "" },
    { exitCode: 0, stdout: '{"decision":"allow","reason":"ok"}' },
  ])
  assert.deepEqual(v, { kind: "allow", reason: "ok" })
})

test("combine: no opinion asks", () => {
  assert.deepEqual(combinePreToolUseDecisions([]), { kind: "ask" })
  assert.deepEqual(combinePreToolUseDecisions([{ exitCode: 0, stdout: "" }]), { kind: "ask" })
})

test("stop loop: at most 3 in a row", () => {
  assert.equal(stopLoopAllows(0), true)
  assert.equal(stopLoopAllows(2), true)
  assert.equal(stopLoopAllows(3), false)
})

test("stop loop: nextStopCount increments only when blocked", () => {
  assert.equal(nextStopCount(1, true), 2)
  assert.equal(nextStopCount(1, false), 1)
})

test("stopHookPrompt includes stderr or a fallback", () => {
  assert.match(stopHookPrompt("falta correr os testes"), /falta correr os testes/)
  assert.match(stopHookPrompt(""), /continuares/)
})

test("escapeCommandForDisplay escapes line breaks, controls and bidi", () => {
  assert.equal(escapeCommandForDisplay("echo hi\nSTOP: x"), "echo hi\\nSTOP: x")
  assert.match(escapeCommandForDisplay("ab"), /\\u0007/)
  assert.match(escapeCommandForDisplay("a‮b"), /\\u202e/)
  assert.equal(escapeCommandForDisplay("normal"), "normal")
  assert.ok(HOOK_REVIEW_LINE_MAX > 0)
})

test("isBlockingRun: a timed-out exit code is not exit 2", () => {
  assert.equal(isBlockingRun({ exitCode: 2, timedOut: false, failed: false }), true)
  assert.equal(isBlockingRun({ exitCode: 2, timedOut: true, failed: false }), false)
  assert.equal(isBlockingRun({ exitCode: 2, timedOut: false, failed: true }), false)
})

test("interpretSubmitHooks: SessionStart exit 2 warns and never blocks", () => {
  const r = interpretSubmitHooks({
    sessionExecutions: [{ exitCode: 2, stdout: "ctx", stderr: "aviso" }],
    submitExecutions: [{ exitCode: 0, stdout: "  " }],
  })
  assert.equal(r.blocked, false)
  assert.equal(r.warned, true)
  assert.equal(r.sessionContext, "")
})

test("interpretSubmitHooks: UserPromptSubmit exit 2 blocks and keeps only SessionStart context", () => {
  const r = interpretSubmitHooks({
    sessionExecutions: [{ exitCode: 0, stdout: "sessão" }],
    submitExecutions: [{ exitCode: 2, stdout: "não entra", stderr: "bloqueado aqui" }],
  })
  assert.equal(r.blocked, true)
  assert.match(r.blockMessage ?? "", /bloqueado aqui/)
  assert.equal(r.sessionContext, "sessão")
  assert.equal(r.submitContext, "")
})

test("interpretSubmitHooks: timed-out submit warns without blocking", () => {
  const r = interpretSubmitHooks({
    sessionExecutions: [],
    submitExecutions: [{ exitCode: 2, stdout: "", timedOut: true }],
  })
  assert.equal(r.blocked, false)
  assert.equal(r.warned, true)
})

test("maySubmissionGoOut: first message without a session goes to the connected session", () => {
  assert.equal(maySubmissionGoOut({ submittedSessionID: undefined, currentSessionID: "s1", stoppedSinceSubmission: false }), true)
  assert.equal(maySubmissionGoOut({ submittedSessionID: undefined, currentSessionID: undefined, stoppedSinceSubmission: false }), false)
})

test("maySubmissionGoOut: second submission while the hook runs does not drop the first", () => {
  // A second submission bumps activity but never the Stop counter.
  assert.equal(maySubmissionGoOut({ submittedSessionID: "s1", currentSessionID: "s1", stoppedSinceSubmission: false }), true)
})

test("maySubmissionGoOut: Stop during the hook drops the submission", () => {
  assert.equal(maySubmissionGoOut({ submittedSessionID: "s1", currentSessionID: "s1", stoppedSinceSubmission: true }), false)
  assert.equal(maySubmissionGoOut({ submittedSessionID: undefined, currentSessionID: "s1", stoppedSinceSubmission: true }), false)
})

test("maySubmissionGoOut: a changed session drops the submission", () => {
  assert.equal(maySubmissionGoOut({ submittedSessionID: "s1", currentSessionID: "s2", stoppedSinceSubmission: false }), false)
  assert.equal(maySubmissionGoOut({ submittedSessionID: "s1", currentSessionID: undefined, stoppedSinceSubmission: false }), false)
})

test("decidePermissionAfterHook: deny after Stop is still answered", () => {
  assert.equal(decidePermissionAfterHook({ verdict: { kind: "deny" }, stoppedDuringHook: true, stillPending: true }), "answerDeny")
  assert.equal(decidePermissionAfterHook({ verdict: { kind: "deny" }, stoppedDuringHook: true, stillPending: false }), "answerDeny")
})

test("decidePermissionAfterHook: allow after Stop shows the card, never auto-approves", () => {
  assert.equal(decidePermissionAfterHook({ verdict: { kind: "allow" }, stoppedDuringHook: true, stillPending: true }), "showCard")
  assert.equal(decidePermissionAfterHook({ verdict: { kind: "allow" }, stoppedDuringHook: true, stillPending: false }), "normalPath")
})

test("decidePermissionAfterHook: without Stop, allow/deny answer and the rest asks", () => {
  assert.equal(decidePermissionAfterHook({ verdict: { kind: "allow" }, stoppedDuringHook: false, stillPending: true }), "answerAllow")
  assert.equal(decidePermissionAfterHook({ verdict: { kind: "deny" }, stoppedDuringHook: false, stillPending: true }), "answerDeny")
  for (const kind of ["ask", "nohook", "changed", "invalid"]) {
    assert.equal(decidePermissionAfterHook({ verdict: { kind }, stoppedDuringHook: false, stillPending: true }), "normalPath", kind)
  }
})

test("decidePermissionAfterHook: ask/nohook/changed after Stop show the card, not autoReply", () => {
  for (const kind of ["ask", "nohook", "changed"]) {
    assert.equal(decidePermissionAfterHook({ verdict: { kind }, stoppedDuringHook: true, stillPending: true }), "showCard", kind)
    assert.equal(decidePermissionAfterHook({ verdict: { kind }, stoppedDuringHook: true, stillPending: false }), "normalPath", kind)
  }
})

test("isHooksChanged: approved before, file present but unapproved or invalid is changed", () => {
  const base = { approvedHashExists: true, trusted: true, fileExists: true, contentApproved: true, fileValid: true }
  assert.equal(isHooksChanged(base), false)
  assert.equal(isHooksChanged({ ...base, contentApproved: false }), true)
  assert.equal(isHooksChanged({ ...base, fileValid: false }), true)
  assert.equal(isHooksChanged({ ...base, contentApproved: false, fileValid: false }), true)
})

test("isHooksChanged: never-approved, untrusted or missing file stays nohook", () => {
  const changed = { trusted: true, fileExists: true, contentApproved: false, fileValid: false }
  assert.equal(isHooksChanged({ approvedHashExists: false, ...changed }), false)
  assert.equal(isHooksChanged({ approvedHashExists: true, ...changed, trusted: false }), false)
  assert.equal(isHooksChanged({ approvedHashExists: true, ...changed, fileExists: false }), false)
})

test("interpretStopHook: only a real exit 2 blocks", () => {
  assert.deepEqual(
    interpretStopHook([{ exitCode: 2, stderr: "continua", timedOut: false, failed: false }]),
    { blocked: true, stderr: "continua" },
  )
  assert.equal(interpretStopHook([{ exitCode: 2, stderr: "x", timedOut: true, failed: false }]).blocked, false)
  assert.equal(interpretStopHook([{ exitCode: 0, stderr: "", timedOut: false, failed: false }]).blocked, false)
})

test("lastStderrLine picks the last non-empty line", () => {
  assert.equal(lastStderrLine("a\n\n  b  \n"), "b")
  assert.equal(lastStderrLine(""), undefined)
})

test("stop loop: counter survives a retry delivery (not reset)", () => {
  // The counter is reset by user sends only; a Stop retry increments it, so
  // the third consecutive block trips stopLoopAllows.
  let n = 0
  for (let i = 0; i < 3; i++) n = nextStopCount(n, true)
  assert.equal(n, 3)
  assert.equal(stopLoopAllows(n), false)
})
