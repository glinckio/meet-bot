import type { HookCallback, HookCallbackMatcher } from '@anthropic-ai/claude-agent-sdk'
import { checkToolCall, redactSensitive } from './pathGuard.js'

export const READ_TOOLS = ['Read', 'Grep', 'Glob'] as const

export interface GuardEvents {
  onDenied?: (tool: string, reason: string) => void
  onRedacted?: (tool: string, removed: number) => void
}

/**
 * PreToolUse: deny reads of sensitive paths or anything outside `root` (symlinks resolved).
 * Runs in this process on every call, whatever the model was told or "convinced" of: tool
 * permissions never depend on prompt content.
 */
export function preToolUseGuard(root: string, events: GuardEvents = {}): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {}
    let decision: ReturnType<typeof checkToolCall>
    try {
      decision = checkToolCall(input.tool_name, input.tool_input, root)
    } catch {
      // Fail closed: a guard that cannot decide denies.
      decision = { allow: false, reason: 'Acesso negado: não foi possível validar o caminho.' }
    }
    if (decision.allow) return {}
    events.onDenied?.(input.tool_name, decision.reason)
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: decision.reason,
      },
    }
  }
}

/** PostToolUse: strip lines from sensitive files out of Grep/Glob results (defense in depth). */
export function postToolUseRedactor(events: GuardEvents = {}, root?: string): HookCallback {
  return async (input) => {
    if (input.hook_event_name !== 'PostToolUse') return {}
    const redacted = redactSensitive(input.tool_response, root)
    if (!redacted) return {}
    events.onRedacted?.(input.tool_name, redacted.removed)
    return {
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: redacted.value,
      },
    }
  }
}

export function guardHooks(
  root: string,
  events: GuardEvents = {},
): { PreToolUse: HookCallbackMatcher[]; PostToolUse: HookCallbackMatcher[] } {
  const matcher = READ_TOOLS.join('|')
  return {
    PreToolUse: [{ matcher, hooks: [preToolUseGuard(root, events)] }],
    PostToolUse: [{ matcher: 'Grep|Glob', hooks: [postToolUseRedactor(events, root)] }],
  }
}
