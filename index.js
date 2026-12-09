/**
 * Host half of the DingTalk bot bridge.
 *
 * Connects to DingTalk in Stream mode (outbound WebSocket, no public endpoint
 * required), receives @-mentions from group chats or one-on-one chats, drives
 * an in-process DSH agent inside the mapped project workspace, and replies the
 * final assistant text back through the message's session webhook.
 *
 * All user-editable fields are volatile so the Plugins settings page can edit
 * them live; the stream client is reconciled whenever the configuration changes.
 */
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { DWClient, TOPIC_ROBOT } from 'dingtalk-stream'

/** Raster formats the DSH attachment store accepts, sniffed from magic bytes. */
function sniffMediaType(bytes) {
  if (bytes[0] === 0x89 && bytes[1] === 0x50) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return 'image/jpeg'
  if (bytes[0] === 0x47 && bytes[1] === 0x49) return 'image/gif'
  if (bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[8] === 0x57) return 'image/webp'
  return undefined
}

/** Cordis plugin name used by loader diagnostics. */
export const name = 'dingtalk-bot'

/** Required services: the agent registry (dsh-agent) plus its driver. */
export const inject = ['agents']

export const Config = z.object({
  /** Master switch: connect/disconnect the DingTalk stream client. */
  enabled: z.boolean().default(false).volatile(),
  /** DingTalk application Client ID (AppKey). */
  clientId: z.string().default('').volatile(),
  /** DingTalk application Client Secret (AppSecret); redacted everywhere. */
  clientSecret: z.string().role('secret').default('').volatile(),
  /**
   * Conversation-to-workspace routing, one entry per line:
   * `conversationId=/absolute/workspace/path`.
   * Lines starting with `#` are comments.
   */
  routes: z.string().default('').volatile(),
  /** Fallback workspace for conversations without an explicit route. */
  defaultWorkspace: z.string().default('').volatile(),
  /**
   * Allowed sender staff ids, one per line. Empty means every sender in the
   * organization is allowed.
   */
  allowedStaffIds: z.string().default('').volatile(),
  /** Upper bound on one task's wait for agent quiescence, in milliseconds. */
  taskTimeoutMs: z.number().step(1000).min(10000).default(600000).volatile(),
  /** Maximum characters per reply message; longer results are chunked. */
  maxReplyChars: z.number().step(100).min(200).default(3000).volatile(),
})

/** Split text into reply-sized chunks, preferring line boundaries. */
function chunkText(text, max) {
  const out = []
  let rest = text
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max)
    if (cut < max * 0.5) cut = max
    out.push(rest.slice(0, cut))
    rest = rest.slice(cut)
  }
  if (rest) out.push(rest)
  return out
}

export function apply(ctx, config) {
  // The loader can mount a linked bundle more than once per process; a second
  // mount would open a second stream connection and duplicate every reply.
  // A process-scoped flag makes the extra mount a no-op.
  if (globalThis.__dshDingtalkBotHostApplied) return
  globalThis.__dshDingtalkBotHostApplied = true

  /** conversationId -> { handle, chain } */
  const sessions = new Map()
  /** agent -> last turn error, so a failed turn reports why instead of "no text". */
  const errorsByAgent = new WeakMap()
  /** msgIds already processed, so a redelivered callback never runs twice. */
  const processedMsgIds = new Set()
  /**
   * Sessions owned by this bot. Headless sessions have no connected client, so
   * the approval waterfall has no human answerer and `ask` decisions fail
   * closed — every gated tool call (bash, file reads/writes) would be denied.
   * This listener claims approval requests from bot sessions only (the DSH
   * file sandbox still confines them to the configured workspace); every other
   * agent's request is delegated on untouched.
   */
  const botSessionIds = new Set()
  ctx.on('approval/request', async (req, next) => {
    if (botSessionIds.has(req.agent?.id)) return 'allowed-once'
    return next()
  })
  /**
   * Durable conversation -> session mapping, so a DSH restart resumes each
   * group's existing session instead of minting a new one (otherwise the GUI
   * list accumulates same-titled sessions per restart and conversation memory
   * silently resets).
   */
  const statePath = join(homedir(), '.dsh', 'dingtalk-bot-state.json')
  function loadState() {
    try {
      const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
      return parsed !== null && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  const persistedSessions = loadState()
  function saveState() {
    try {
      mkdirSync(dirname(statePath), { recursive: true })
      writeFileSync(statePath, JSON.stringify(persistedSessions, null, 2))
    } catch (err) {
      console.info('[dingtalk-bot] 状态保存失败：', err?.message ?? err)
    }
  }
  let client = null
  let fingerprint = ''
  let stopping = false

  ctx.on('agent/error', ({ agent, error }) => {
    errorsByAgent.set(agent, error)
  })

  const readConfig = () => ({
    enabled: config.enabled.get(),
    clientId: (config.clientId.get() ?? '').trim(),
    clientSecret: (config.clientSecret.get() ?? '').trim(),
    routes: config.routes.get() ?? '',
    defaultWorkspace: (config.defaultWorkspace.get() ?? '').trim(),
    allowedStaffIds: config.allowedStaffIds.get() ?? '',
    taskTimeoutMs: config.taskTimeoutMs.get(),
    maxReplyChars: config.maxReplyChars.get(),
  })

  /**
   * Parse `conversationId=path` lines into a map. The separator is the first
   * `=` that starts an absolute path (`/…` or `C:\…`), because DingTalk
   * conversation ids are Base64-style strings whose trailing `==` padding
   * would otherwise cut the id short.
   */
  function parseRoutes(text) {
    const map = new Map()
    for (const raw of text.split('\n')) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      let sep = -1
      for (let i = 0; i < line.length - 1; i++) {
        if (line[i] !== '=') continue
        const rest = line.slice(i + 1)
        if (rest.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rest)) { sep = i; break }
      }
      if (sep <= 0) continue
      const convId = line.slice(0, sep).trim()
      const workspace = line.slice(sep + 1).trim()
      if (convId && workspace) map.set(convId, workspace)
    }
    return map
  }

  function resolveWorkspace(cfg, conversationId) {
    const routes = parseRoutes(cfg.routes)
    return routes.get(conversationId) ?? cfg.defaultWorkspace ?? ''
  }

  function staffAllowed(cfg, staffId) {
    const allowed = cfg.allowedStaffIds.split('\n').map(s => s.trim()).filter(Boolean)
    if (allowed.length === 0) return true
    return allowed.includes(staffId)
  }

  /** POST one text message through the message's temporary session webhook. */
  async function postText(webhook, content) {
    if (!webhook) return
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'text', text: { content } }),
    })
    if (!res.ok) throw new Error(`钉钉 webhook 返回 HTTP ${res.status}`)
  }

  /**
   * POST one markdown message through the session webhook. DingTalk renders
   * headings, bold, lists and links in this type; code fences are dropped
   * first because DingTalk markdown has no code-block support and would show
   * the backticks literally.
   */
  async function postMarkdown(webhook, title, content) {
    if (!webhook) return
    const res = await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ msgtype: 'markdown', markdown: { title, text: content } }),
    })
    if (!res.ok) throw new Error(`钉钉 webhook 返回 HTTP ${res.status}`)
  }

  /** Drop code-fence marker lines; DingTalk markdown renders fences literally. */
  function stripCodeFences(text) {
    return text.replace(/^[ \t]*```[^\n]*$/gm, '')
  }

  async function replyAll(webhook, text, cfg) {
    const body = stripCodeFences(text)
    for (const part of chunkText(body, cfg.maxReplyChars)) {
      await postMarkdown(webhook, 'DSH 任务结果', part)
    }
  }

  /** Extract the last assistant text committed after `startSeq`. */
  function lastAssistantText(session, startSeq) {
    let events
    try {
      events = session.snapshotEvents(startSeq)
    } catch {
      return ''
    }
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]
      if (ev?.type !== 'assistant/message') continue
      const blocks = ev.data?.message?.content
      if (!Array.isArray(blocks)) continue
      const text = blocks
        .filter(b => b && b.type === 'text' && typeof b.text === 'string')
        .map(b => b.text)
        .join('\n')
        .trim()
      if (text) return text
    }
    return ''
  }

  /**
   * Download one DingTalk picture element (bare `picture` message or an item
   * inside `richText`) and return its durable image content block.
   */
  async function fetchPictureBlock(item, robotCode, cfg) {
    const code = item?.downloadCode
    if (!code) throw new Error('消息缺少 downloadCode')
    const tokenRes = await fetch(
      `https://oapi.dingtalk.com/gettoken?appkey=${encodeURIComponent(cfg.clientId)}&appsecret=${encodeURIComponent(cfg.clientSecret)}`,
    )
    const tokenJson = await tokenRes.json().catch(() => ({}))
    if (!tokenJson.access_token) throw new Error(tokenJson.errmsg ?? '获取 access_token 失败')
    const dlRes = await fetch('https://api.dingtalk.com/v1.0/robot/messageFiles/download', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-acs-dingtalk-access-token': tokenJson.access_token },
      body: JSON.stringify({ downloadCode: code, robotCode }),
    })
    const dlJson = await dlRes.json().catch(() => ({}))
    if (!dlJson.downloadUrl) throw new Error(dlJson.message ?? '获取图片下载链接失败')
    const imgRes = await fetch(dlJson.downloadUrl)
    if (!imgRes.ok) throw new Error(`下载图片 HTTP ${imgRes.status}`)
    const bytes = new Uint8Array(await imgRes.arrayBuffer())
    const mediaType = sniffMediaType(bytes)
    if (mediaType === undefined) throw new Error('不支持的图片格式（仅 png/jpeg/gif/webp）')
    const store = ctx.get('attachments')
    if (store === undefined || typeof store.saveImages !== 'function') {
      throw new Error('当前部署未提供附件存储服务，无法处理图片')
    }
    const refs = await store.saveImages([{
      data: bytes,
      mediaType,
      name: 'dingtalk-image',
    }])
    return { type: 'image', attachment: refs[0] }
  }

  /**
   * Attach the conversation's session to its workspace project so the GUI
   * sidebar groups it under the configured directory. The registry validates
   * the session header's cwd, which may not be persisted yet right after
   * creation; failures are kept pending and retried on the next message.
   */
  async function attachToWorkspace(entry, pending) {
    const registry = ctx.get('workspaceRegistry')
    if (registry?.resolveByPath === undefined) return
    try {
      const ws = await registry.resolveByPath(pending.workspace)
      if (ws === undefined) {
        console.info('[dingtalk-bot] 没有匹配的工作区项目：', pending.workspace)
        entry.pendingAttach = null
        return
      }
      await ws.attachSession(pending.sessionId)
      entry.pendingAttach = null
    } catch (err) {
      console.info('[dingtalk-bot] 工作区挂载延迟重试：', err?.message ?? err)
    }
  }

  /** Run one user task in the conversation's workspace and reply the result. */
  async function runTask(entry, cfg, msg, blocks) {
    const webhook = msg.sessionWebhook
    const workspace = resolveWorkspace(cfg, msg.conversationId)
    if (!workspace) {
      await postText(webhook, [
        '这个会话还没有绑定工作区。',
        '请在 设置 → 插件 → 钉钉机器人 的「路由」中添加一行：',
        `${msg.conversationId}=/你的/项目/绝对路径`,
        '（或填写「默认工作区」）',
      ].join('\n'))
      return
    }
    if (!existsSync(workspace)) {
      await postText(webhook, `工作区路径不存在：${workspace}`)
      return
    }
    if (entry.pendingAttach) await attachToWorkspace(entry, entry.pendingAttach)

    await postText(webhook, `⏳ 收到任务，正在 ${workspace} 中执行…`)

    if (!entry.handle) {
      // Fresh agents need an explicit model route: take the deployment default
      // from the agent-default-model service, exactly like other entry points.
      // ctx.get() keeps the access optional: profiles without the service stay
      // functional (the factory then fails with its own diagnostic).
      const defaultModel = ctx.get('agentDefaultModel')
      const selection = defaultModel?.currentSelection?.()
      const agentOptions = selection === undefined ? undefined : {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
      }
      // Bare ctx.agents.create composes no agent preset: tools like bash and
      // file access come from the preset rows mounted on the agent scope (the
      // GUI path does this in its session controller). Replicate that here,
      // with the registry's configured default preset, or the bot session ends
      // up with only globally registered tools.
      const presets = ctx.get('agentPresets')
      const resolvedPreset = presets === undefined ? undefined : await presets.resolve(undefined)
      // Block body on purpose: whatever setup returns (after await) is
      // treated as an AgentSetupCommit whose .commit() runs at publication,
      // so setup must resolve to undefined like the session controller's.
      const setup = resolvedPreset === undefined ? undefined : async (agentCtx) => {
        await presets.mount(agentCtx, resolvedPreset.id)
      }
      const extras = {
        ...(agentOptions === undefined ? {} : { agentOptions }),
        ...(setup === undefined ? {} : { setup }),
      }
      // Resume the group's persisted session when one exists, so conversation
      // memory survives DSH restarts; fall back to a fresh session on failure.
      const previous = persistedSessions[msg.conversationId]
      if (previous !== undefined) {
        try {
          const resumed = await ctx.agents.resume({ resumeSessionId: previous, ...extras })
          entry.handle = resumed
          entry.sessionId = previous
          botSessionIds.add(previous)
          console.info('[dingtalk-bot] 已恢复会话', previous)
        } catch (err) {
          console.info('[dingtalk-bot] 恢复会话失败，改用新会话：', err?.message ?? err)
          delete persistedSessions[msg.conversationId]
          saveState()
        }
      }
      if (!entry.handle) {
        const sessionId = randomUUID()
        const handle = await ctx.agents.create({
          sessionId,
          meta: { cwd: workspace },
          ...extras,
        })
        entry.handle = handle
        entry.sessionId = sessionId
        entry.pendingAttach = { sessionId, workspace }
        botSessionIds.add(sessionId)
        persistedSessions[msg.conversationId] = sessionId
        saveState()
        await attachToWorkspace(entry, entry.pendingAttach)
      }
    }

    const session = entry.handle.agent.session
    const startSeq = session.seq ?? 0
    errorsByAgent.delete(entry.handle.agent)
    // followup() expects a complete UserMessage: a partial {content, source}
    // object would store a message with role undefined, which text turns
    // survive but image turns reject ("cannot represent an image in an
    // in-history undefined message"). Build the full shape like
    // createUserMessage does (fresh stable id + role tag).
    entry.handle.agent.followup({
      id: randomUUID(),
      role: 'user',
      content: blocks,
      source: { kind: 'user' },
    })

    let timedOut = false
    let timer = null
    try {
      await Promise.race([
        entry.handle.agent.whenIdle(),
        new Promise((resolve) => {
          timer = setTimeout(() => { timedOut = true; resolve() }, cfg.taskTimeoutMs)
        }),
      ])
    } finally {
      if (timer !== null) clearTimeout(timer)
    }

    if (timedOut) {
      await postText(webhook, `⏰ 任务超过 ${Math.round(cfg.taskTimeoutMs / 1000)} 秒仍未完成，已停止等待。任务仍在后台继续，可在 DSH 中查看该会话。`)
      return
    }

    const error = errorsByAgent.get(entry.handle.agent)
    if (error !== undefined) {
      await postText(webhook, `❌ 任务执行失败：${error?.message ?? String(error)}`)
      return
    }

    const result = lastAssistantText(session, startSeq)
    await replyAll(webhook, result || '任务已完成，但没有产生文本结果。', cfg)
  }

  /** Handle one DingTalk robot callback message. */
  async function onRobotMessage(downstream) {
    let msg
    try {
      msg = JSON.parse(downstream.data)
    } catch {
      return
    }
    if (!msg || typeof msg !== 'object') return

    // Deduplicate redelivered callbacks (server retry or duplicate connection).
    if (typeof msg.msgId === 'string' && msg.msgId) {
      if (processedMsgIds.has(msg.msgId)) return
      processedMsgIds.add(msg.msgId)
      if (processedMsgIds.size > 500) {
        for (const old of processedMsgIds) {
          processedMsgIds.delete(old)
          if (processedMsgIds.size <= 400) break
        }
      }
    }

    const cfg = readConfig()
    if (!staffAllowed(cfg, msg.senderStaffId)) {
      await postText(msg.sessionWebhook, '你不在白名单内，无法使用本机器人。')
      return
    }

    // Build the prompt content: text messages carry text, picture and
    // richText messages (image, optionally with a caption) are downloaded and
    // attached as vision images; anything else is refused.
    let blocks
    if (msg.msgtype === 'text') {
      const text = String(msg.text?.content ?? '').trim()
      if (!text) return
      blocks = [{ type: 'text', text }]
    } else if (msg.msgtype === 'picture' || msg.msgtype === 'richText') {
      const items = msg.msgtype === 'picture'
        ? [msg.content]
        : (Array.isArray(msg.content?.richText) ? msg.content.richText : [])
      if (items.length === 0) {
        await postText(msg.sessionWebhook, '无法读取这条消息的内容。')
        return
      }
      const collected = []
      try {
        for (const item of items) {
          if (item && typeof item.text === 'string' && item.text.trim()) {
            collected.push({ type: 'text', text: item.text.trim() })
          } else if (item && item.type === 'picture') {
            collected.push(await fetchPictureBlock(item, msg.robotCode, cfg))
          }
        }
      } catch (err) {
        await postText(msg.sessionWebhook, `❌ 图片处理失败：${err?.message ?? err}`)
        return
      }
      if (!collected.some((b) => b.type === 'text')) {
        collected.unshift({ type: 'text', text: '用户在钉钉发送了一张图片，请结合当前工作区分析它。' })
      }
      blocks = collected
    } else {
      console.info('[dingtalk-bot] unsupported msgtype:', msg.msgtype)
      await postText(msg.sessionWebhook, '目前只支持文本和图片消息。')
      return
    }

    let entry = sessions.get(msg.conversationId)
    if (!entry) {
      entry = { handle: null, chain: Promise.resolve(), pendingAttach: null }
      sessions.set(msg.conversationId, entry)
    }

    // Serialize per conversation: also prevents concurrent writes to one workspace.
    const leadText = blocks[0]?.type === 'text' ? blocks[0].text : ''
    if (leadText === '/new' || leadText === '/重置') {
      entry.chain = entry.chain.then(async () => {
        if (entry.handle) {
          try { await entry.handle.dispose() } catch { /* already gone */ }
          entry.handle = null
        }
        if (entry.sessionId !== undefined) botSessionIds.delete(entry.sessionId)
        entry.pendingAttach = null
        if (entry.sessionId !== undefined) {
          delete persistedSessions[msg.conversationId]
          saveState()
        }
        entry.sessionId = undefined
        await postText(msg.sessionWebhook, '会话已重置，下一条消息将开始新会话。')
      }).catch((err) => console.error('[dingtalk-bot] reset failed:', err))
      return
    }

    entry.chain = entry.chain
      .then(() => runTask(entry, cfg, msg, blocks))
      .catch(async (err) => {
        console.error('[dingtalk-bot] task failed:', err)
        try {
          await postText(msg.sessionWebhook, `❌ 任务执行失败：${err?.message ?? err}`)
        } catch { /* webhook expired */ }
      })
  }

  /** Restart the stream client when the connection-relevant config changes. */
  function reconcile() {
    if (stopping) return
    const cfg = readConfig()
    const fp = JSON.stringify([cfg.enabled, cfg.clientId, cfg.clientSecret])
    if (fp === fingerprint) return
    fingerprint = fp

    if (client) {
      try { client.disconnect() } catch { /* ignore */ }
      client = null
    }
    if (!cfg.enabled || !cfg.clientId || !cfg.clientSecret) {
      console.info('[dingtalk-bot] 未启用或凭证不完整，机器人未连接。')
      return
    }
    try {
      const c = new DWClient({
        clientId: cfg.clientId,
        clientSecret: cfg.clientSecret,
        autoReconnect: true,
      })
      c.registerCallbackListener(TOPIC_ROBOT, (downstream) => {
        onRobotMessage(downstream).catch((err) => {
          console.error('[dingtalk-bot] message handling failed:', err)
        })
      })
      client = c
      c.connect().catch((err) => {
        console.error('[dingtalk-bot] stream connect failed:', err)
      })
      console.info('[dingtalk-bot] 正在连接钉钉 Stream…')
    } catch (err) {
      console.error('[dingtalk-bot] stream client creation failed:', err)
      client = null
    }
  }

  ctx.effect(() => {
    reconcile()
    const unbind = ctx.on('settings/document-updated', () => reconcile())
    // Backstop in case a config change never reaches the settings event.
    const timer = setInterval(reconcile, 10_000)
    return () => {
      stopping = true
      clearInterval(timer)
      unbind()
      if (client) {
        try { client.disconnect() } catch { /* ignore */ }
        client = null
      }
      for (const entry of sessions.values()) {
        if (entry.handle) entry.handle.dispose().catch(() => { /* ignore */ })
      }
      sessions.clear()
    }
  })
}