// Only the original desktop input can arm one continuation. A fresh successful
// reply on the same route is a passive availability signal, never a probe.
import { createHash } from 'node:crypto'
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { CLAUDE_SESSION_UUID } from './claude-session-relocation.mjs'
import type { SessionStore } from './store.mjs'
import type { RuntimeEvent, RuntimeTurnContext, ThreadRecord, TurnRecord } from './types.mjs'
import { debugLog, nowSeconds, projectSlugs } from './util.mjs'

export const SUPPLY_PROMPT =
  'Continue the interrupted request in this conversation from its last confirmed step. Respond in text only. Do not use tools, start jobs or take external actions. If an action is needed or its result is uncertain, describe what remains to be verified and stop.'
export const SUPPLY_CLAIM = Symbol('internal supply continuation')
const CHECKS = [30, 90, 210, 450, 900]
export const SUPPLY_WINDOW = 900

export interface SupplyWait {
  thread_id: string
  failed_id: string
  session_id: string
  checkpoint: string
  input_hash: string
  client_hash: string
  binding: string
  route: string
  ended: number
  signal_id: string | null
  signal_at: number | null
}

const hash = (fields: unknown[]) =>
  createHash('sha256').update(JSON.stringify(fields)).digest('hex')

export const inputHash = (text: string) => createHash('sha256').update(text).digest('hex')

// Another client can continue Claude directly, without creating an adapter
// turn. Confirm the terminal error and its human parent in a bounded tail.
export function checkSupplyHead(
  root: string,
  cwd: string,
  session: string,
  point: Pick<NonNullable<RuntimeTurnContext['supplyCheckpoint']>, 'message' | 'inputHash'>,
): void {
  if (!CLAUDE_SESSION_UUID.test(session)) throw new Error('invalid supply session')
  // The desktop may name a symlink while the CLI uses its real path.
  // Two distinct transcript candidates are ambiguous even with the same ID.
  const paths = projectSlugs(cwd)
    .map((slug) => join(root, 'projects', slug, session + '.jsonl'))
    .filter(existsSync)
  const [path] = paths
  if (!path || paths.length !== 1) throw new Error('missing or ambiguous supply transcript')
  if (!lstatSync(path).isFile()) throw new Error('invalid supply transcript')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const { size, dev, ino, ctimeMs } = fstatSync(fd)
    const tail = Buffer.alloc(Math.min(size, 128 * 1024))
    if (readSync(fd, tail, 0, tail.length, size - tail.length) !== tail.length)
      throw new Error('incomplete supply transcript')
    const current = lstatSync(path)
    if (
      !current.isFile() ||
      current.size !== size ||
      current.dev !== dev ||
      current.ino !== ino ||
      current.ctimeMs !== ctimeMs
    )
      throw new Error('supply transcript moved')
    const lines = tail.toString('utf8').split('\n')
    if (size > tail.length) lines.shift()
    // Do not skip later commands, sidechains or unknown records. They
    // could reflect work another client performed after the failure.
    const last = lines
      .filter((line) => line.trim())
      .slice(-2)
      .map((line) => JSON.parse(line))
    const error = last.at(-1)
    const input = last.at(-2)
    const content = input?.message?.content
    const stub = error?.message?.content
    const errorText =
      typeof stub === 'string'
        ? stub
        : Array.isArray(stub) && stub.length === 1 && stub[0]?.type === 'text'
          ? stub[0].text
          : null
    const part = Array.isArray(content) && content.length === 1 ? content[0] : undefined
    const text = typeof content === 'string' ? content : part?.type === 'text' ? part.text : null
    if (
      error?.type !== 'assistant' ||
      error.isSidechain ||
      error.uuid !== point.message ||
      error.sessionId !== session ||
      error.isApiErrorMessage !== true ||
      !supplyError(errorText) ||
      input?.type !== 'user' ||
      input.isSidechain ||
      input.isMeta ||
      input.toolUseResult != null ||
      input.sessionId !== session ||
      !input.uuid ||
      error.parentUuid !== input.uuid ||
      (input.turnOrigin ?? input.origin?.kind) !== 'human' ||
      (input.origin?.kind != null && input.origin.kind !== 'human') ||
      typeof text !== 'string' ||
      inputHash(text) !== point.inputHash
    )
      throw new Error('original supply checkpoint changed')
  } finally {
    closeSync(fd)
  }
}

export function supplyRoute(c: RuntimeTurnContext): string | null {
  if (
    !c.model ||
    c.runtimeType ||
    c.purpose !== 'normal' ||
    c.persistSession === false ||
    c.claudeHooks?.length
  )
    return null
  return hash([c.model, c.modelProfileId, c.modelProfileFingerprint])
}

export function binding(t: ThreadRecord): string {
  return hash([
    t.id,
    t.cwd,
    t.claudeSessionCwd,
    t.claudeSessionId,
    t.runtimeBackend,
    t.modelProvider,
    t.model,
    t.modelProfileFingerprint,
    t.reasoningEffort,
    t.approvalPolicy,
    t.sandboxMode,
    t.approvalsReviewer,
    t.permissionProfileId,
    t.collaborationMode,
    t.baseInstructions,
    t.developerInstructions,
    t.personality,
    t.threadSource,
    t.forkedFromId,
    t.ephemeral,
  ])
}

export type SupplyInput = Pick<SupplyWait, 'input_hash' | 'client_hash'>

export function supplyInput(turn: TurnRecord, prompt?: string): SupplyInput | null {
  const first = turn.items[0]
  if (
    turn.rootTurnId ||
    turn.items.length !== 1 ||
    first?.type !== 'userMessage' ||
    !first.clientId?.trim() ||
    first.content.length !== 1 ||
    first.content[0]?.type !== 'text'
  )
    return null
  const text = first.content[0].text
  if (
    (prompt != null && prompt !== text) ||
    !text.trim() ||
    text.trimStart().startsWith('/') ||
    text === SUPPLY_PROMPT
  )
    return null
  return { input_hash: inputHash(text), client_hash: inputHash(first.clientId) }
}

// Use the same identity checks when recording availability and when
// consuming it. A reply with additional actions is not a text-only signal.
export function supplyReply(turn: TurnRecord): SupplyInput | null {
  const first = turn.items[0]
  const answer = turn.items.at(-1)
  if (
    turn.status !== 'completed' ||
    turn.error != null ||
    !first ||
    turn.items.slice(1, -1).some((item) => item.type !== 'reasoning') ||
    answer?.type !== 'agentMessage' ||
    answer.phase !== 'final_answer' ||
    !answer.text.trim() ||
    /^api error:/i.test(answer.text.trim())
  )
    return null
  return supplyInput({ ...turn, items: [first] })
}

export function sameSupplyInput(turn: TurnRecord, expected: SupplyInput): boolean {
  const input = supplyInput(turn)
  const error = turn.error as { message?: unknown; codexErrorInfo?: unknown } | null
  return (
    input?.input_hash === expected.input_hash &&
    input.client_hash === expected.client_hash &&
    (error?.codexErrorInfo === 'internalServerError' ||
      error?.codexErrorInfo === 'serverOverloaded') &&
    supplyError(error.message)
  )
}

export function supplyError(text: unknown): boolean {
  return (
    typeof text === 'string' &&
    /^API Error: 503[ \t]+(?:no eligible upstream account(?: is currently available)?|upstream overloaded|the upstream request failed \(overloaded\))(?: and the upstream request failed \(overloaded\)|, temporary failure)?[.]?[ \t]*$/i.test(
      text,
    )
  )
}

export function safeSupplyEvent(e: RuntimeEvent): boolean {
  switch (e.type) {
    case 'session':
    case 'checkpoint':
    case 'usage':
    case 'metrics':
    case 'completed':
      return true
    case 'retrying':
      return (
        !e.agentId &&
        !e.toolUseId &&
        e.status === 503 &&
        (!e.category || ['server_error', 'overloaded'].includes(e.category))
      )
    case 'usage_progress':
    case 'text_delta':
    case 'message_boundary':
      return e.failedRequest === true
    default:
      // Includes partial tool input, hooks, delegations and unknown new events.
      return false
  }
}

export function safeReplyEvent(e: RuntimeEvent): boolean {
  switch (e.type) {
    case 'reasoning_delta':
      return true
    case 'usage_progress':
    case 'text_delta':
    case 'message_boundary':
      return !e.failedRequest
    default:
      return safeSupplyEvent(e)
  }
}

export function exhaustedSupply(e: Extract<RuntimeEvent, { type: 'completed' }>): boolean {
  return (
    !e.success &&
    e.failure?.status === 503 &&
    !e.failure.startupFailure &&
    (!e.failure.category || ['server_error', 'overloaded'].includes(e.failure.category)) &&
    (!e.failure.terminalReason || e.failure.terminalReason === 'api_error') &&
    supplyError(e.result)
  )
}

// Absolute offsets survive restarts. Timers only check the local receipt. A
// positive signal may wake an already cooled-down turn without another poll.
export class SupplyRecovery {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly store: SessionStore
  private readonly resume: (wait: SupplyWait) => Promise<void>
  private stopped = false

  constructor(store: SessionStore, resume: (wait: SupplyWait) => Promise<void>) {
    this.store = store
    this.resume = resume
    for (const row of store.supplyWaits()) this.arm(row)
  }

  stop(): void {
    this.stopped = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
  }

  // Wake only rows created by this path. No scan of old failures on startup.
  arm(row: SupplyWait): void {
    if (this.stopped) return
    clearTimeout(this.timers.get(row.failed_id))
    const age = nowSeconds() - row.ended
    const offset = row.signal_at != null ? 30 : (CHECKS.find((t) => t > age) ?? SUPPLY_WINDOW)
    const delay = age < 0 ? 0 : Math.max(0, offset - age) * 1000
    const timer = setTimeout(() => {
      this.timers.delete(row.failed_id)
      this.check(row)
    }, delay)
    timer.unref?.()
    this.timers.set(row.failed_id, timer)
  }

  private check(row: SupplyWait): void {
    if (this.stopped) return
    try {
      const current = this.store.supplyWaits(row.failed_id)[0]
      if (!current) return
      const age = nowSeconds() - current.ended
      if (age < 0 || age >= SUPPLY_WINDOW) {
        this.store.cancelSupply(current.thread_id, current.failed_id)
      } else if (age < 30 || !current.signal_id) {
        this.arm(current)
      } else {
        void this.resume(current).catch(() => {
          // A cross-process winner has already changed the durable claim.
          if (!this.stopped) this.cancel(current)
        })
      }
    } catch {
      debugLog('supply.check_unavailable', { turnId: row.failed_id })
    }
  }

  private cancel(row: SupplyWait): void {
    try {
      this.store.cancelSupply(row.thread_id, row.failed_id, true)
    } catch {
      debugLog('supply.cancel_unavailable', { turnId: row.failed_id })
    }
  }
}
