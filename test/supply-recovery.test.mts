import './support/hermetic-env.mjs'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { type TestContext, test } from 'node:test'
import { setImmediate as yieldLoop } from 'node:timers/promises'
import { NativeClaudeRuntime } from '../src/native-runtime.mjs'
import { CodexClaudeAppServer } from '../src/server.mjs'
import { SessionStore } from '../src/store.mjs'
import { SUPPLY_PROMPT, SUPPLY_WINDOW, supplyInput } from '../src/supply-recovery.mjs'
import type { RuntimeEvent, RuntimeHandlers, RuntimeTurnContext } from '../src/types.mjs'
import { projectSlugs } from '../src/util.mjs'
import { type InProcessApp, scriptedRuntime, withInProcessApp } from './fixtures/in-process-app.mjs'

const fixtureStart = Date.UTC(2024, 0, 1)
const unavailable = 'API Error: 503 no eligible upstream account'
const overloaded = 'API Error: 503 upstream overloaded, temporary failure'
const original = 'summarize the current work'
const desktop = { clientUserMessageId: 'desktop-original' }
const route = { model: 'sonnet', threadSource: 'user' }
const transcript = { sessionTranscript: ({ cwd }: { cwd: string }) => ({ configDir: cwd }) }
type Options = {
  before?: RuntimeEvent[]
  pendingSend?: (context: RuntimeTurnContext) => Promise<void>
  greenText?: string
  greenClientId?: string
  signal?: Record<string, unknown>
  stub?: string
  otherSession?: boolean
  noTranscript?: boolean
  onResume?: (handlers: RuntimeHandlers) => Promise<void>
  failDuplicate?: boolean
  signalEvents?: RuntimeEvent[]
  failure?: string
  again?: boolean
  start?: Record<string, unknown>
  status?: number
}
async function scenario(
  t: TestContext,
  opts: Options,
  body: (
    app: InProcessApp,
    thread: string,
    failed: string,
    calls: RuntimeTurnContext[],
    green: (model?: string) => Promise<void>,
    advance: (seconds: number) => Promise<void>,
  ) => Promise<void>,
) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: fixtureStart })
  const calls: RuntimeTurnContext[] = []
  const advance = async (seconds: number) => {
    t.mock.timers.tick(seconds * 1000)
    for (let i = 0; i < 6; i++) await yieldLoop()
  }
  const runtime = scriptedRuntime(
    async (context, handlers) => {
      const { onEvent } = handlers
      if (context.supplyCheckpoint) {
        context.supplyCheckpoint.beforeLaunch()
        await opts.pendingSend?.(context)
        context.supplyCheckpoint.beforeSend()
        await opts.onResume?.(handlers)
      }
      calls.push(context)
      const sid =
        context.supplyCheckpoint && opts.otherSession
          ? 'different-session'
          : (context.claudeSessionId ?? randomUUID())
      await onEvent({ type: 'session', claudeSessionId: sid })
      await onEvent({
        type: 'checkpoint',
        claudeSessionId: sid,
        messageUuid: 'm-' + context.turnId,
      })
      if (
        calls.length === 1 ||
        (opts.again && context.prompt === SUPPLY_PROMPT) ||
        (opts.failDuplicate && context.prompt === original)
      ) {
        for (const e of opts.before ?? []) await onEvent(e)
        const result = opts.failure ?? unavailable
        const [slug] = projectSlugs(context.cwd)
        assert.ok(slug)
        const dir = join(context.cwd, 'projects', slug)
        mkdirSync(dir, { recursive: true })
        const lines = [
          {
            type: 'user',
            sessionId: sid,
            uuid: 'input',
            turnOrigin: 'human',
            message: { content: original },
          },
          {
            type: 'assistant',
            sessionId: sid,
            uuid: 'm-' + context.turnId,
            parentUuid: 'input',
            isApiErrorMessage: true,
            message: { content: result },
          },
        ]
        appendFileSync(
          join(dir, sid + '.jsonl'),
          lines.map((e) => JSON.stringify(e) + '\n').join(''),
        )
        await onEvent({ type: 'text_delta', delta: opts.stub ?? result, failedRequest: true })
        await onEvent({
          type: 'completed',
          success: false,
          result,
          failure: {
            status: opts.status ?? 503,
            category: 'server_error',
            terminalReason: 'api_error',
          },
        })
        return
      }
      if (!context.supplyCheckpoint)
        for (const event of opts.signalEvents ?? []) await onEvent(event)
      await onEvent({ type: 'text_delta', delta: 'verified progress' })
      await onEvent({ type: 'completed', success: true, result: 'verified progress' })
    },
    opts.noTranscript ? {} : transcript,
  )
  await withInProcessApp(
    runtime,
    async (app) => {
      const thread = await app.startThread({ ...route, cwd: app.home })
      const failed = await app.startTurn(thread, original, { ...desktop, ...opts.start })
      assert.equal((await app.turnCompleted(failed)).status, 'failed')
      const green = async (model = route.model) => {
        await advance(2)
        const sibling = await app.startThread({ ...route, model, cwd: app.home })
        assert.equal(
          (
            await app.turnCompleted(
              await app.startTurn(sibling, opts.greenText ?? 'another task', {
                clientUserMessageId: opts.greenClientId ?? 'other-turn',
                ...opts.signal,
              }),
            )
          ).status,
          'completed',
        )
      }
      await body(app, thread, failed, calls, green, advance)
    },
    { env: { CLAUDE_CODEX_MODELS: 'sonnet,haiku' } },
  )
}

test('same route recovers once, same thread and native session, no original input replay', async (t) => {
  await scenario(t, {}, async (app, thread, failed, calls, green, advance) => {
    assert.equal(app.store.supplyWaits().length, 1)
    await green()
    assert.equal(app.store.supplyWaits()[0]?.failed_id, failed)
    await advance(27)
    assert.equal(calls.length, 2)
    await advance(1)
    const recovered = await app.waitFor(() => calls[2])
    assert.equal(recovered.threadId, thread)
    assert.equal(recovered.claudeSessionId, app.store.turnCheckpoint(failed)?.sessionId)
    assert.equal(recovered.prompt, SUPPLY_PROMPT)
    assert.equal((await app.turnCompleted(recovered.turnId)).status, 'completed')
    assert.equal(app.store.getTurn(recovered.turnId)?.rootTurnId, failed)
    assert.equal(app.store.supplyWaits().length, 0)
    await advance(1000)
    assert.equal(calls.length, 3)
  })
})

test('unavailable provider stays passive, exponential checks expire without a send', async (t) => {
  await scenario(t, {}, async (app, _thread, _failed, calls, _green, advance) => {
    const times: number[] = []
    const read = app.store.supplyWaits.bind(app.store)
    t.mock.method(app.store, 'supplyWaits', (id?: string) => {
      if (id) times.push(Date.now())
      return read(id)
    })
    for (const seconds of [30, 60, 120, 240, 450]) await advance(seconds)
    assert.deepEqual(
      times.map((ms) => (ms - fixtureStart) / 1000),
      [30, 90, 210, 450, 900],
    )
    assert.equal(read().length, 0)
    assert.equal(calls.length, 1)
  })
})

for (const [name, before] of [
  [
    'completed write',
    [
      {
        type: 'tool_use',
        toolUseId: 'call-1',
        toolName: 'Write',
        input: { file_path: 'fixture', content: 'a' },
      },
      { type: 'tool_result', toolUseId: 'call-1', content: 'ok', isError: false },
    ],
  ],
  [
    'ambiguous write',
    [{ type: 'tool_use', toolUseId: 'call-2', toolName: 'Bash', input: { command: 'fixture' } }],
  ],
  ['partial answer', [{ type: 'text_delta', delta: 'already acted' }]],
] as [string, RuntimeEvent[]][]) {
  test(name + ' requires original receipt', async (t) => {
    await scenario(t, { before }, async (app, _thread, _failed, calls, green, advance) => {
      assert.equal(app.store.supplyWaits().length, 0)
      await green()
      await advance(SUPPLY_WINDOW)
      assert.equal(calls.length, 2)
    })
  })
}

for (const action of [
  'user',
  'interrupt',
  'archive',
  'route',
  'manual-continue',
  'queue',
  'late write',
]) {
  test(action + ' beats a pending continuation', async (t) => {
    await scenario(t, {}, async (app, thread, failed, calls, green, advance) => {
      await green()
      assert.equal(app.store.supplyWaits().length, 1)
      if (action === 'user' || action === 'manual-continue')
        await app.turnCompleted(await app.startTurn(thread, action === 'user' ? 'next task' : ''))
      if (action === 'interrupt')
        await app.request('turn/interrupt', { threadId: thread, turnId: failed })
      if (action === 'archive') await app.request('thread/archive', { threadId: thread })
      if (action === 'queue')
        await app.request('thread/queue/add', {
          threadId: thread,
          input: [{ type: 'text', text: 'queue me' }],
        })
      if (action === 'route') {
        const record = app.store.getThread(thread)
        assert.ok(record)
        app.store.upsertThread({ ...record, model: 'other' })
      }
      if (action === 'late write')
        app.store.appendItem(failed, {
          type: 'functionCallOutput',
          id: 'external',
          name: 'send',
          namespace: null,
          output: 'unknown',
        })
      await advance(30)
      await advance(1000)
      assert.equal(calls.filter((c) => c.prompt === SUPPLY_PROMPT).length, 0)
      assert.equal(app.store.supplyWaits().length, 0)
    })
  })
}

for (const [reason, options] of [
  ['scheduled', { start: { turnOrigin: 'scheduled' } }],
  ['non-supply 503', { failure: 'API Error: 503 invalid request' }],
  ['unrelated status', { status: 401 }],
  ['missing desktop identity', { start: { clientUserMessageId: '' } }],
] as [string, Options][]) {
  test(reason + ' is not an ordinary supply retry', async (t) => {
    await scenario(t, options, async (app) => {
      assert.equal(app.store.supplyWaits().length, 0)
    })
  })
}

test('wrong model does not open the gate; recovered provider falls back to 503 only once', async (t) => {
  await scenario(
    t,
    { again: true, failure: overloaded },
    async (app, thread, _failed, calls, green, advance) => {
      await green('haiku')
      await advance(30)
      assert.equal(calls.length, 2)
      assert.equal(app.store.supplyWaits().length, 1)
      await green()
      await advance(1)
      const recovery = await app.waitFor(() => calls.find((c) => c.prompt === SUPPLY_PROMPT))
      assert.equal((await app.turnCompleted(recovery.turnId)).status, 'failed')
      await green()
      await advance(1000)
      assert.equal(calls.filter((c) => c.threadId === thread).length, 2)
    },
  )
})

test('reopen SQLite before wake, competing claim and restart after claim cannot send twice', async (t) => {
  await scenario(t, {}, async (app, thread, failed, calls, green, advance) => {
    await green()
    const path = join(app.home, 'state.sqlite')
    const replay = scriptedRuntime(async (context, { onEvent }) => {
      context.supplyCheckpoint?.beforeSend()
      calls.push(context)
      await onEvent({ type: 'text_delta', delta: 'resumed' })
      await onEvent({ type: 'completed', success: true, result: 'resumed' })
    }, transcript)
    const other = new CodexClaudeAppServer(new SessionStore(path), replay)
    try {
      await advance(30)
      await app.waitFor(() => calls.find((c) => c.prompt === SUPPLY_PROMPT))
      await app.waitFor(() =>
        app.store.lastTurn(thread)?.status === 'completed' ? true : undefined,
      )
      assert.equal(app.store.lastTurn(thread)?.rootTurnId, failed)
    } finally {
      await other.stop()
    }
    const reopened = new CodexClaudeAppServer(new SessionStore(path), replay)
    try {
      await advance(1000)
      assert.equal(calls.filter((c) => c.threadId === thread).length, 2)
    } finally {
      await reopened.stop()
    }
  })
})

for (const head of [
  'original',
  'advanced',
  'system event',
  'extra prompt',
  'sidechain',
  'missing',
  'scheduled',
  'directory alias',
  'ambiguous',
  'live process',
  'command hooks',
]) {
  test('native SDK checkpoint: ' + head, async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: fixtureStart })
    const config = mkdtempSync(join(tmpdir(), 'supply-recovery-'))
    t.after(() => rmSync(config, { recursive: true, force: true }))
    const runtime = new NativeClaudeRuntime()
    const prior = { closed: false, lastContext: {} }
    const run = runtime.runTurn.bind(runtime)
    t.mock.method(
      runtime,
      'runTurn',
      async (context: RuntimeTurnContext, handlers: RuntimeHandlers) => {
        if (!context.supplyCheckpoint) return run(context, handlers)
        // Never execute hooks or launch a real process, even if this regresses.
        if (head === 'command hooks') {
          const hook = {
            event: 'SessionStart',
            matcher: null,
            command: 'fixture',
            args: [],
            shell: 'sh' as const,
            timeoutSec: 1,
            async: false,
            if: null,
            onFailure: 'continue' as const,
            source: 'fixture',
          }
          return run({ ...context, claudeHooks: [hook] }, handlers)
        }
        if (head !== 'live process') return run(context, handlers)
        const sessions = Reflect.get(runtime, 'sessions') as Map<string, unknown>
        sessions.set(context.threadId, prior)
        try {
          return await run(context, handlers)
        } finally {
          sessions.delete(context.threadId)
        }
      },
    )
    const nativeId = randomUUID()
    const attempts: Array<string | undefined> = []
    let path = ''
    Reflect.set(runtime, 'sdk', {
      query: async function* ({
        options,
        prompt,
      }: {
        options: {
          resume?: string
          cwd: string
          tools?: string[]
          allowedTools?: string[]
          mcpServers?: unknown
          strictMcpConfig?: boolean
          permissionMode?: string
          allowDangerouslySkipPermissions?: boolean
          settings?: { disableAllHooks?: boolean }
          env?: Record<string, string>
          enableFileCheckpointing?: boolean
          canUseTool?: () => Promise<{ behavior: string }>
          onElicitation?: () => Promise<{ action: string }>
        }
        prompt: AsyncIterable<{ message: { content: unknown } }>
      }) {
        const item = await prompt[Symbol.asyncIterator]().next()
        if (options.resume) {
          assert.deepEqual(options.tools, [])
          assert.deepEqual(options.allowedTools, [])
          assert.deepEqual(options.mcpServers, {})
          assert.equal(options.strictMcpConfig, true)
          assert.equal(options.permissionMode, 'dontAsk')
          assert.ok(!options.allowDangerouslySkipPermissions)
          assert.equal(options.settings?.disableAllHooks, true)
          assert.equal(options.env?.CLAUDE_CODE_DISABLE_AUTO_MEMORY, '1')
          assert.equal(options.env?.CLAUDE_CODE_DISABLE_CRON, '1')
          assert.ok(!options.enableFileCheckpointing)
          assert.equal((await options.canUseTool?.())?.behavior, 'deny')
          assert.equal((await options.onElicitation?.())?.action, 'cancel')
          assert.equal(item.value.message.content, SUPPLY_PROMPT)
        }
        attempts.push(options.resume)
        const first = attempts.length === 1
        const session = first ? nativeId : (options.resume ?? randomUUID())
        const answer = first ? unavailable : 'verified response'
        const message = {
          id: randomUUID(),
          role: 'assistant',
          model: first ? '<synthetic>' : 'sonnet',
          content: [{ type: 'text', text: answer }],
        }
        const uuid = randomUUID()
        if (first && head !== 'missing') {
          const slugs = projectSlugs(options.cwd)
          const slug = head === 'directory alias' ? slugs[1] : slugs[0]
          assert.ok(slug)
          const dir = join(config, 'projects', slug)
          mkdirSync(dir, { recursive: true })
          path = join(dir, session + '.jsonl')
          const parts = [
            {
              type: 'user',
              sessionId: session,
              uuid: 'input',
              turnOrigin: head === 'scheduled' ? 'scheduled' : 'human',
              message: {
                content:
                  head === 'extra prompt'
                    ? [
                        { type: 'text', text: 'unverified context' },
                        { type: 'text', text: original },
                      ]
                    : original,
              },
            },
            {
              type: 'assistant',
              sessionId: session,
              uuid,
              parentUuid: 'input',
              isApiErrorMessage: true,
              message,
            },
          ]
          appendFileSync(path, parts.map((e) => JSON.stringify(e) + '\n').join(''))
          if (head === 'ambiguous') {
            const second = slugs[1]
            assert.ok(second)
            const copy = join(config, 'projects', second)
            mkdirSync(copy, { recursive: true })
            copyFileSync(path, join(copy, session + '.jsonl'))
          }
        }
        yield {
          type: 'assistant',
          uuid,
          session_id: session,
          message,
          ...(first ? { error: 'server_error', isApiErrorMessage: true } : {}),
        }
        yield {
          type: 'result',
          session_id: session,
          subtype: first ? 'error_during_execution' : 'success',
          is_error: first,
          result: answer,
          ...(first ? { terminal_reason: 'api_error', api_error_status: 503 } : {}),
        }
      },
    })
    await withInProcessApp(
      runtime,
      async (app) => {
        const cwd =
          head === 'ambiguous' || head === 'directory alias' ? join(config, 'alias') : app.home
        if (cwd !== app.home) symlinkSync(app.home, cwd, 'dir')
        const thread = await app.startThread({
          ...route,
          cwd,
          approvalPolicy: 'never',
          sandbox: 'danger-full-access',
        })
        const id = await app.startTurn(thread, original, desktop)
        const first = await app.turnCompleted(id)
        assert.equal(first.status, 'failed')
        assert.equal(app.store.supplyWaits().length, 1)
        if (head === 'system event' || head === 'sidechain')
          appendFileSync(
            path,
            JSON.stringify(
              head === 'system event'
                ? { type: 'system', subtype: 'local_command', sessionId: nativeId }
                : { type: 'assistant', isSidechain: true, sessionId: nativeId },
            ) + '\n',
          )
        if (head === 'advanced')
          appendFileSync(
            path,
            JSON.stringify({
              type: 'user',
              sessionId: nativeId,
              uuid: randomUUID(),
              turnOrigin: 'human',
              message: { content: 'user took over' },
            }) + '\n',
          )
        t.mock.timers.tick(3000)
        const other = await app.startThread({ ...route, cwd: app.home })
        const second = await app.startTurn(other, 'fixture', { clientUserMessageId: 'independent' })
        assert.equal((await app.turnCompleted(second)).status, 'completed')
        t.mock.timers.tick(30000)
        await app.waitFor(() => (!app.store.supplyWaits().length ? true : undefined))
        const eligible = head === 'original' || head === 'directory alias'
        if (head === 'live process' || head === 'command hooks') {
          const child = await app.waitFor(() => app.store.listTurns(thread)[1])
          assert.equal((await app.turnCompleted(child.id)).status, 'failed')
          assert.equal(prior.closed, false)
        } else if (eligible) {
          const child = await app.waitFor(() => app.store.listTurns(thread)[1])
          const end = await app.turnCompleted(child.id)
          assert.equal(child.rootTurnId, id)
          assert.equal(end.status, 'completed')
        } else {
          assert.equal(app.store.lastTurn(thread)?.id, id)
        }
        assert.deepEqual(
          attempts,
          eligible ? [undefined, undefined, nativeId] : [undefined, undefined],
        )
      },
      { env: { CLAUDE_CODEX_MODELS: 'sonnet,haiku', CLAUDE_CONFIG_DIR: config } },
    )
  })
}

test('only the restarted server owns a pending wake', async (t) => {
  await scenario(t, {}, async (app, thread, failed, calls, green, advance) => {
    await green()
    await app.server.stop()
    const path = join(app.home, 'state.sqlite')
    const reopened = new SessionStore(path)
    const replacement = new CodexClaudeAppServer(
      reopened,
      scriptedRuntime(async (context, { onEvent }) => {
        context.supplyCheckpoint?.beforeSend()
        calls.push(context)
        await onEvent({ type: 'text_delta', delta: 'progress following a reboot' })
        await onEvent({ type: 'completed', success: true, result: 'progress following a reboot' })
      }, transcript),
    )
    try {
      await advance(32)
      await app.waitFor(() =>
        reopened.lastTurn(thread)?.status === 'completed' ? true : undefined,
      )
      assert.equal(reopened.lastTurn(thread)?.rootTurnId, failed)
      assert.equal(calls.filter((c) => c.threadId === thread).length, 2)
    } finally {
      await replacement.stop()
    }
  })
})

test('a newer outage invalidates the green signal', async (t) => {
  await scenario(t, {}, async (app, _thread, _failed, calls, green, advance) => {
    await green()
    const [row] = app.store.supplyWaits()
    assert.ok(row?.signal_id)
    app.store.signalSupply(row.route, null)
    await advance(100)
    assert.equal(calls.length, 2)
    await green()
    await advance(1)
    await app.waitFor(() => calls.find((c) => c.prompt === SUPPLY_PROMPT))
    assert.equal(calls.filter((c) => c.prompt === SUPPLY_PROMPT).length, 1)
  })
})

test('an unresolved preceding operation prevents automatic continuation of a new input', async (t) => {
  await scenario(t, {}, async (app, thread, failed, calls, green, advance) => {
    const [row] = app.store.supplyWaits()
    assert.ok(row)
    app.store.cancelSupply(thread, failed)
    const turn = app.store.getTurn(failed)
    assert.ok(turn)
    const next = {
      ...turn,
      id: 'later-attempt',
      startedAt: fixtureStart / 1000 + 1,
      completedAt: fixtureStart / 1000 + 2,
      items: [
        {
          type: 'userMessage' as const,
          id: 'next',
          clientId: 'new-client',
          content: [{ type: 'text' as const, text: 'continue' }],
        },
      ],
    }
    app.store.upsertTurn(next)
    app.store.setTurnCheckpoint(next.id, { sessionId: row.session_id, messageUuid: 'later' })
    const identity = supplyInput(next)
    assert.ok(identity)
    assert.equal(
      app.store.transaction(() => app.store.waitForSupply(next.id, row.route, identity)),
      undefined,
    )
    await green()
    await advance(120)
    assert.equal(calls.length, 2)
  })
})

for (const [reason, options] of [
  ['duplicate client ID', { greenClientId: desktop.clientUserMessageId }],
  ['same text, different client ID', { greenText: original }],
] as [string, Options][]) {
  test(reason + ' is not an independent recovery signal', async (t) => {
    await scenario(t, options, async (app, _thread, _failed, calls, green, advance) => {
      await green()
      assert.ok(!app.store.supplyWaits()[0]?.signal_id)
      await advance(SUPPLY_WINDOW)
      assert.equal(calls.length, 2)
    })
  })
}

for (const message of [
  'API Error: 503 upstream is not overloaded',
  'API Error: 503 invalid request, no eligible upstream account',
  'API Error: 503 expired access',
  'API Error: 503 upstream overloaded?',
  'API Error: 503 upstream overloaded: invalid credentials',
  'API Error: 503 no eligible upstream account; request rejected',
  'API Error: 503 upstream overloaded\nAPI Error: 400 invalid request',
]) {
  test('reject ambiguous service error: ' + message, async (t) => {
    await scenario(t, { failure: message }, async (app) => {
      assert.equal(app.store.supplyWaits().length, 0)
    })
  })
}

for (const action of [
  'interrupt root',
  'queue',
  'take over',
  'new outage',
  'late tool',
  'sibling retry',
  'signal gained a tool',
  'injected input',
  'changed input',
  'new client ID',
  'reclassified failure',
  'changed signal profile',
  'missing signal',
]) {
  test('between reservation and native send: ' + action, async (t) => {
    let resume: RuntimeTurnContext | undefined
    let releaseSend: () => void = () => {}
    const blocked = new Promise<void>((resolve) => {
      releaseSend = resolve
    })
    await scenario(
      t,
      {
        pendingSend: async (context) => {
          resume = context
          await blocked
        },
      },
      async (app, thread, failed, calls, green, advance) => {
        await green()
        const [wait] = app.store.supplyWaits()
        assert.ok(wait?.signal_id)
        await advance(32)
        const reserved = await app.waitFor(() => resume)
        assert.equal(reserved.threadId, thread)
        assert.equal(calls.length, 2)
        let manual: string | undefined
        if (action === 'interrupt root')
          await app.request('turn/interrupt', { threadId: thread, turnId: failed })
        if (action === 'take over')
          manual = await app.startTurn(thread, original, { clientUserMessageId: 'manual-retry' })
        if (action === 'queue') {
          const other = new SessionStore(join(app.home, 'state.sqlite'))
          try {
            other.mutateQueue(thread, () => [
              {
                id: 'new',
                clientUserMessageId: 'new',
                input: [{ type: 'text', text: 'new task' }],
              },
            ])
            other.mutateQueue(thread, () => [])
          } finally {
            other.close()
          }
        }
        if (action === 'new outage') app.store.signalSupply(wait.route, null)
        if (action === 'injected input')
          app.store.addInjectedItems(thread, [
            { type: 'message', role: 'user', content: 'take over' },
          ])
        if (action === 'sibling retry') {
          const sibling = await app.startThread({ ...route, cwd: app.home })
          manual = await app.startTurn(sibling, original, { clientUserMessageId: 'manual' })
        }
        if (action === 'signal gained a tool')
          app.store.appendItem(wait.signal_id, {
            type: 'functionCallOutput',
            id: 'late',
            namespace: null,
            name: 'update',
            output: 'unknown',
          })
        if (action === 'late tool')
          app.store.appendItem(failed, {
            type: 'functionCallOutput',
            id: 'out',
            name: 'send',
            namespace: null,
            output: 'unknown',
          })
        if (action === 'changed input' || action === 'new client ID') {
          const row = app.store.getTurn(failed)
          assert.ok(row)
          const item = row.items[0]
          assert.ok(item?.type === 'userMessage')
          if (action === 'changed input') item.content = [{ type: 'text', text: 'another request' }]
          else item.clientId = 'other'
          app.store.upsertTurn(row)
        }
        if (action === 'changed signal profile') {
          const signal = app.store.getTurn(wait.signal_id)
          assert.ok(signal)
          const origin = app.store.getThread(signal.threadId)
          assert.ok(origin)
          app.store.upsertThread({ ...origin, modelProfileFingerprint: 'changed' })
        }
        if (action === 'reclassified failure') {
          const prior = app.store.getTurn(failed)
          assert.ok(prior)
          app.store.upsertTurn({
            ...prior,
            error: {
              message: 'API Error: 503 invalid request',
              codexErrorInfo: 'internalServerError',
            },
          })
        }
        if (action === 'missing signal') {
          const signal = app.store.getTurn(wait.signal_id)
          assert.ok(signal)
          app.store.deleteRecentTurns(signal.threadId, 1)
        }
        assert.throws(() => reserved.supplyCheckpoint?.beforeLaunch())
        releaseSend()
        await advance(1)
        assert.notEqual((await app.turnCompleted(reserved.turnId)).status, 'completed')
        if (manual) assert.equal((await app.turnCompleted(manual)).status, 'completed')
        assert.equal(calls.filter((c) => c.prompt === SUPPLY_PROMPT).length, 0)
        assert.equal(calls.filter((c) => c.prompt === original).length, manual ? 2 : 1)
        await advance(SUPPLY_WINDOW)
        assert.equal(app.store.supplyWaits().length, 0)
      },
    )
  })
}

test('same input before claim takes precedence even with a new client message ID', async (t) => {
  await scenario(t, {}, async (app, thread, _failed, calls, green, advance) => {
    await green()
    await advance(27)
    const manual = await app.startTurn(thread, original, { clientUserMessageId: 'manual' })
    assert.equal((await app.turnCompleted(manual)).status, 'completed')
    await advance(SUPPLY_WINDOW)
    assert.equal(calls.filter((c) => c.prompt === SUPPLY_PROMPT).length, 0)
    assert.equal(calls.filter((c) => c.threadId === thread).length, 2)
  })
})

test('a consumed send permit cannot be used twice even before completion', async (t) => {
  let refused = false
  await scenario(
    t,
    {
      pendingSend: async (context) => {
        const permit = context.supplyCheckpoint
        assert.ok(permit)
        permit.beforeSend()
        assert.throws(() => permit.beforeSend(), /reservation lost/)
        refused = true
      },
    },
    async (app, thread, _failed, calls, green, advance) => {
      await green()
      await advance(33)
      const child = await app.waitFor(() => app.store.listTurns(thread)[1])
      assert.equal((await app.turnCompleted(child.id)).status, 'failed')
      assert.equal(refused, true)
      assert.equal(calls.length, 2)
    },
  )
})

for (const [name, options] of [
  ['scheduled', { signal: { turnOrigin: 'scheduled' } }],
  ['plan', { signal: { planMode: true } }],
  ['no desktop ID', { greenClientId: '' }],
  [
    'hidden context',
    {
      signal: { additionalContext: { page: { value: 'synthetic context', kind: 'application' } } },
    },
  ],
  ['command', { greenText: '/help' }],
  [
    'partial tool',
    { signalEvents: [{ type: 'tool_use', toolUseId: 'x', toolName: 'Write', input: {} }] },
  ],
] as [string, Options][]) {
  test('not an independent interactive reply: ' + name, async (t) => {
    await scenario(t, options, async (app, _thread, _failed, calls, green, advance) => {
      await green()
      assert.ok(!app.store.supplyWaits()[0]?.signal_id)
      await advance(32)
      assert.equal(calls.length, 2)
    })
  })
}

for (const [name, options] of [
  ['conflicting error stub', { stub: 'API Error: 401 invalid credentials' }],
  ['moved session', { before: [{ type: 'session', claudeSessionId: 'another-session' }] }],
  [
    'additional prompt',
    { start: { additionalContext: { page: { value: 'synthetic context', kind: 'application' } } } },
  ],
  [
    'unknown runtime warning',
    { before: [{ type: 'notice', level: 'warning', message: 'unknown outcome' }] },
  ],
] as [string, Options][]) {
  test('ambiguous original: ' + name, async (t) => {
    await scenario(t, options, async (app) => assert.equal(app.store.supplyWaits().length, 0))
  })
}

for (const action of ['same ID', 'same input', 'retry then signal', 'both failed']) {
  test('a sibling retry supersedes the pending send: ' + action, async (t) => {
    await scenario(
      t,
      { failDuplicate: action === 'both failed' },
      async (app, _thread, _failed, calls, green, advance) => {
        if (action === 'same ID' || action === 'same input') await green()
        const sibling = await app.startThread({ ...route, cwd: app.home })
        const manual = await app.startTurn(
          sibling,
          action === 'same ID' ? 'changed task' : original,
          action === 'same ID' ? desktop : { clientUserMessageId: 'different' },
        )
        assert.equal(
          (await app.turnCompleted(manual)).status,
          action === 'both failed' ? 'failed' : 'completed',
        )
        if (action === 'retry then signal' || action === 'both failed') await green()
        await advance(35)
        await advance(SUPPLY_WINDOW)
        assert.equal(calls.filter((c) => c.supplyCheckpoint).length, 0)
      },
    )
  })
}

test('a recovery never invokes the configured completion program', async (t) => {
  await scenario(t, {}, async (app, thread, _failed, calls, green, advance) => {
    const notify = t.mock.method(
      app.server as unknown as { notifyTurnComplete(): void },
      'notifyTurnComplete',
      () => {},
    )
    await green()
    assert.equal(notify.mock.callCount(), 1)
    await advance(32)
    const child = await app.waitFor(() => calls[2])
    assert.equal(child.threadId, thread)
    assert.equal((await app.turnCompleted(child.turnId)).status, 'completed')
    assert.equal(notify.mock.callCount(), 1)
  })
})

test('a mismatched native session cannot replace the original session or checkpoint', async (t) => {
  await scenario(t, { otherSession: true }, async (app, thread, _failed, calls, green, advance) => {
    await green()
    await advance(32)
    const child = await app.waitFor(() => calls[2])
    assert.equal((await app.turnCompleted(child.turnId)).status, 'failed')
    assert.equal(app.store.getThread(thread)?.claudeSessionId, child.claudeSessionId)
    assert.ok(!app.store.turnCheckpoint(child.turnId))
  })
})

test('a runtime without transcript verification never receives a continuation', async (t) => {
  await scenario(t, { noTranscript: true }, async (app, thread, failed, calls, green, advance) => {
    await green()
    await advance(32)
    assert.equal(calls.length, 2)
    assert.equal(app.store.lastTurn(thread)?.id, failed)
    assert.equal(app.store.supplyWaits().length, 0)
  })
})

test('identical words in a different directory do not suppress an independent task', async (t) => {
  await scenario(t, {}, async (app, _thread, _failed, calls, green, advance) => {
    const cwd = join(app.home, 'other')
    mkdirSync(cwd)
    const other = await app.startThread({ ...route, cwd })
    await app.turnCompleted(
      await app.startTurn(other, original, { clientUserMessageId: 'unrelated' }),
    )
    await green()
    await advance(32)
    await app.waitFor(() => calls.find((c) => c.supplyCheckpoint))
    assert.equal(calls.filter((c) => c.supplyCheckpoint).length, 1)
  })
})

test('an automatic turn declines tool and permission callbacks without asking the client', async (t) => {
  let checked = false
  await scenario(
    t,
    {
      onResume: async (handlers) => {
        const decision = await handlers.onPermissionRequest({
          type: 'permission_request',
          requestId: 'request',
          toolUseId: 'call',
          toolName: 'Write',
          input: {},
        })
        assert.equal(decision.decision, 'decline')
        const result = await handlers.onDynamicToolCall?.(
          { callId: 'call', namespace: null, tool: 'send', arguments: {} },
          new AbortController().signal,
        )
        assert.equal(result?.success, false)
        checked = true
      },
    },
    async (app, thread, _failed, _calls, green, advance) => {
      await green()
      await advance(32)
      const child = await app.waitFor(() => app.store.listTurns(thread)[1])
      assert.equal((await app.turnCompleted(child.id)).status, 'completed')
      assert.ok(checked)
    },
  )
})
