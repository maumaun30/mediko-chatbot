import { createSession, findOrCreateCustomerSession, findSessionPhoto, sessionExists, loadHistory, saveMessagePair, getFullHistory, recordCustomerMessage, getSession, markCustomerSeen } from '../services/sessionService.js'
import { isWithinBusinessHours, getBusinessHours, getAwayMessage, getWidgetTexts, aiEnabled, nextOpenAt } from '../services/settingsService.js'
import { publicSchedule, isOpenAt } from '../services/hours.js'
import { lookupOrderStatus, createAttemptLimiter } from '../services/orderLookup.js'
import { normalizePhMobile } from '../services/phone.js'
import { verifyChatLink, verifyCustomerTicket, bearerFrom } from '../services/agentAuth.js'
import { corsOriginFor } from '../plugins/security.js'
import { hooks } from '../services/chatEvents.js'
import { processMessage } from '../services/conversationManager.js'
import { buildMessages }  from '../services/promptService.js'
import { streamChat }     from '../services/geminiService.js'
import { fromWidgetRequest } from '../channels/widgetAdapter.js'
import { subscribeWidget, unsubscribeWidget, notifySessionUpdated } from '../services/agentService.js'
import { spamCheck, consumeAiQuota, throttleMessage } from '../services/aiRateLimit.js'
import { maskId } from '../services/redact.js'
import { decodeBase64Image, MAX_PHOTO_BYTES, readPhoto, savePhoto } from '../services/photoStore.js'

// Open an SSE stream with the right CORS header (reply.raw bypasses @fastify/cors).
function openSSE(request, reply) {
  const corsOrigin = corsOriginFor(request.headers.origin)

  reply.raw.writeHead(200, {
    'Content-Type':                'text/event-stream',
    'Cache-Control':               'no-cache, no-transform',
    'Connection':                  'keep-alive',
    'X-Accel-Buffering':           'no',
    'Access-Control-Allow-Origin': corsOrigin,
    'Access-Control-Allow-Headers':'Content-Type'
  })
  return (data) => reply.raw.write(`data: ${JSON.stringify(data)}\n\n`)
}

const sessionCreateSchema = {
  body: {
    type: 'object',
    required: ['customerName', 'customerEmail', 'customerPhone'],
    properties: {
      customerName:  { type: 'string', minLength: 1, maxLength: 100 },
      customerEmail: { type: 'string', format: 'email' },
      customerPhone: { type: 'string', minLength: 1, maxLength: 40 },
      metadata:      { type: 'object' }
    }
  },
  response: { 201: { type: 'object', properties: { sessionId: { type: 'string' } } } }
}

const messageSchema = {
  body: {
    type: 'object',
    required: ['message', 'sessionId'],
    properties: {
      message:     { type: 'string', minLength: 1, maxLength: 2000 },
      sessionId:   { type: 'string', format: 'uuid' },
      hidePreview: { type: 'boolean' }
    }
  }
}

const orderStatusSchema = {
  body: {
    type: 'object',
    required: ['order', 'contact'],
    properties: {
      order:   { type: 'string', minLength: 1, maxLength: 30 },
      contact: { type: 'string', minLength: 3, maxLength: 254 }
    }
  }
}

const typingSchema = {
  body: {
    type: 'object',
    required: ['sessionId'],
    properties: { sessionId: { type: 'string', format: 'uuid' } }
  }
}

const chatSchema = {
  body: {
    type: 'object',
    required: ['message', 'sessionId'],
    properties: {
      message:   { type: 'string', minLength: 1, maxLength: 2000 },
      sessionId: { type: 'string', format: 'uuid' }
    }
  }
}

const historySchema = {
  params:      { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string', format: 'uuid' } } },
  querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100, default: 50 } } }
}

export default async function chatRoutes(fastify, opts = {}) {

  // GET /api/chat/config - public widget config
  fastify.get('/config', async (_request, reply) => {
    // One snapshot of the hours, so online and nextOpenAt can't disagree.
    const bh     = await getBusinessHours()
    const now    = new Date()
    const online = isOpenAt(bh, now)
    const next   = online ? null : nextOpenAt(bh, now)
    return reply.send({
      aiEnabled:   aiEnabled(),
      online,
      nextOpenAt:  next ? next.toISOString() : null,
      awayMessage: await getAwayMessage(),
      texts:       await getWidgetTexts(),
      schedule:    publicSchedule(bh)
    })
  })


  // POST /api/chat/session
  fastify.post('/session', { schema: sessionCreateSchema }, async (request, reply) => {
    const { customerName, customerEmail, customerPhone, metadata } = request.body
    if (!customerName.trim()) {
      return reply.status(400).send({ error: 'Please enter your name.' })
    }
    const phone = normalizePhMobile(customerPhone)
    if (!phone) {
      return reply.status(400).send({ error: 'Please enter a valid mobile number (09XXXXXXXXX).' })
    }
    const sessionId = await createSession({
      channel: 'widget', customerName: customerName.trim(), customerEmail, customerPhone: phone, metadata
    })
    return reply.status(201).send({ sessionId })
  })


  // POST /api/chat/customer-session - a signed-in store customer's one chat.
  // Authorization: Bearer <ticket from the gateway> (it checked who they are).
  // No form: name/email/phone come from the ticket. Same session in the app
  // and on the website, kept for good (staff closing it doesn't start a new one).
  const findCustomerSession = opts.findOrCreateCustomerSession || findOrCreateCustomerSession
  fastify.post('/customer-session', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } }
  }, async (request, reply) => {
    const ticket = verifyCustomerTicket(bearerFrom(request.headers.authorization))
    if (!ticket) return reply.status(401).send({ error: 'Please sign in again to chat.' })
    const phone = ticket.phone ? normalizePhMobile(ticket.phone) : null
    const source = request.body && typeof request.body.source === 'string' ? request.body.source.slice(0, 20) : 'widget'
    const sessionId = await findCustomerSession({
      customerKey: ticket.customerKey, name: ticket.name, email: ticket.email, phone, metadata: { source, signedIn: true }
    })
    return reply.send({ sessionId })
  })


  // POST /api/chat/message - customer message to the human team
  fastify.post('/message', {
    schema: messageSchema,
    config: { rateLimit: { max: 15, timeWindow: '1 minute' } }
  }, async (request, reply) => {
    const { sessionId, message, hidePreview = false } = request.body

    const spam = spamCheck(sessionId, message)
    if (spam.blocked) {
      return reply.status(429).send({ error: throttleMessage(spam.reason) })
    }

    if (!(await sessionExists(sessionId))) {
      return reply.status(404).send({ error: 'Session not found. Please refresh the page.' })
    }

    const { message: saved, isFirst } = await recordCustomerMessage(sessionId, message, { hidePreview })
    try {
      const session = await getSession(sessionId)
      if (session) await hooks.onCustomerMessage(session, saved, isFirst)
    } catch (err) {
      fastify.log.error({ err: err.message, sessionId: maskId(sessionId) }, 'onCustomerMessage hook failed')
    }

    const online = await isWithinBusinessHours()
    return reply.send({ message: saved, away: online ? null : await getAwayMessage() })
  })


  // POST /api/chat/photo - a customer photo (base64 JPEG/PNG/WebP, max 6 MB)
  // as its own chat message. Stored privately (photoStore.js); agents see it in
  // Gateway, the customer through GET /photo/:id with their session id.
  const PHOTO_TEXT = 'Sent a photo'
  fastify.post('/photo', {
    bodyLimit: Math.ceil(MAX_PHOTO_BYTES * 1.4) + 4096,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { body: { type: 'object', required: ['sessionId', 'data'], properties: {
      sessionId: { type: 'string', format: 'uuid' },
      data: { type: 'string', minLength: 16 },
      caption: { type: 'string', maxLength: 500 }
    } } }
  }, async (request, reply) => {
    const { sessionId, data, caption } = request.body
    if (!(await sessionExists(sessionId))) return reply.status(404).send({ error: 'Session not found. Please refresh the page.' })
    const buf = decodeBase64Image(data)
    if (!buf) return reply.status(400).send({ error: 'That photo could not be read.' })
    let saved
    try {
      saved = await savePhoto(buf)
    } catch (err) {
      if (err.statusCode === 400) return reply.status(400).send({ error: err.message })
      throw err
    }
    const text = (caption || '').trim() || PHOTO_TEXT
    const { message, isFirst } = await recordCustomerMessage(sessionId, text, { image: { id: saved.id, ext: saved.ext } })
    try {
      const session = await getSession(sessionId)
      if (session) await hooks.onCustomerMessage(session, message, isFirst)
    } catch (err) {
      fastify.log.error({ err: err.message, sessionId: maskId(sessionId) }, 'onCustomerMessage hook failed (photo)')
    }
    return reply.send({ message })
  })

  // GET /api/chat/photo/:id?sessionId= - a photo from this customer's own chat.
  fastify.get('/photo/:id', {
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      querystring: { type: 'object', required: ['sessionId'], properties: { sessionId: { type: 'string', format: 'uuid' } } }
    }
  }, async (request, reply) => {
    const meta = await findSessionPhoto(request.query.sessionId, request.params.id)
    const photo = meta && (await readPhoto(meta.id, meta.ext))
    if (!photo) return reply.status(404).send({ error: 'Photo not found' })
    return reply
      .header('Content-Type', photo.mime)
      .header('Cache-Control', 'private, max-age=86400')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .send(photo.body)
  })

  // POST /api/chat/order-status - "Track my order" (no chat session needed).
  // Relayed to Gateway, which answers only when the email/mobile matches the
  // order; a missing order and a wrong contact look the same.
  const orderAttempts = opts.orderAttempts || createAttemptLimiter({ max: 10, windowMs: 60 * 60 * 1000 })
  const orderLookup = opts.lookupOrderStatus || lookupOrderStatus
  fastify.post('/order-status', {
    schema: orderStatusSchema,
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } }
  }, async (request, reply) => {
    const m = /^\s*(?:order\s*)?(?:no\.?\s*)?#?\s*(\d{3,10})\s*$/i.exec(request.body.order)
    if (!m) return reply.status(400).send({ error: 'Please enter a valid order number.' })
    const contact = request.body.contact.trim()
    if (!contact.includes('@') && !normalizePhMobile(contact)) {
      return reply.status(400).send({ error: 'Please enter the email or mobile number used for the order.' })
    }
    if (!orderAttempts.hit(m[1])) {
      return reply.status(429).send({ error: 'Too many attempts for this order. Please try again later.' })
    }
    const res = await orderLookup({ order: m[1], contact })
    if (!res.ok) return reply.status(503).send({ error: 'Order tracking isn’t available right now. Please try again later.' })
    return reply.send(res.found ? { found: true, status: res.status } : { found: false })
  })

  // POST /api/chat/typing - own bucket so typing never drains the global limit
  fastify.post('/typing', {
    schema: typingSchema,
    config: { rateLimit: { max: 60, timeWindow: '1 minute' } }
  }, async (request, reply) => {
    try {
      // Only real sessions reach the agents' screens.
      if (await (opts.sessionExists || sessionExists)(request.body.sessionId)) {
        await hooks.onCustomerTyping(request.body.sessionId)
      }
    } catch (err) {
      fastify.log.error({ err: err.message }, 'onCustomerTyping hook failed')
    }
    return reply.status(204).send()
  })


  // GET /api/chat/resume?t=<signed link token>
  fastify.get('/resume', async (request, reply) => {
    const sessionId = verifyChatLink(String(request.query?.t || ''))
    if (!sessionId) return reply.status(410).send({ error: 'expired' })
    return reply.send({ sessionId })
  })


  // POST /api/chat  — widget SSE streaming endpoint
  // Per-IP rate limit (tighter than the global default) on the expensive route.
  fastify.post('/', {
    schema: chatSchema,
    config: { rateLimit: { max: 15, timeWindow: '1 minute' } }
  }, async (request, reply) => {

    if (!aiEnabled()) return reply.status(409).send({ error: 'AI is off' })

    // ── 1. Normalise to channel-agnostic format ──────────────
    let msg
    try {
      msg = fromWidgetRequest(request.body)
    } catch (err) {
      return reply.status(400).send({ error: err.message })
    }

    // ── 1b. Spam guard — block bursts / duplicate floods before any work ─
    const spam = spamCheck(msg.sessionId, msg.text)
    if (spam.blocked) {
      const send = openSSE(request, reply)
      send({ type: 'chunk', text: throttleMessage(spam.reason) })
      send({ type: 'done', tokens: 0 })
      reply.raw.end()
      return
    }

    // ── 2. Conversation manager — check mode, detect handoff ─
    let decision
    try {
      decision = await processMessage(msg)
    } catch (err) {
      if (err.code === 'SESSION_NOT_FOUND') {
        return reply.status(404).send({ error: 'Session not found. Please refresh the page.' })
      }
      throw err
    }

    // ── 3. Open SSE stream ───────────────────────────────────
    const send = openSSE(request, reply)

    // ── 4. Handle off-topic, handoff, and agent cases ──────────
    if (decision.type === 'off_topic') {
      send({ type: 'chunk', text: decision.replyText })
      send({ type: 'done', tokens: 0 })
      reply.raw.end()
      return
    }

    if (decision.type === 'handoff_requested') {
      const isOpen = await isWithinBusinessHours()
      if (!isOpen) {
        const bh = await getBusinessHours()
        const awayMsg = bh?.awayMessage || 'Pasensya na po, wala pa kaming available na agent ngayon. Maaari kayong mag-iwan ng mensahe at babalik kami sa inyo sa susunod na araw ng negosyo.'
        send({ type: 'chunk', text: awayMsg })
        send({ type: 'done', tokens: 0 })
      } else {
        send({ type: 'handoff', message: 'Sandali lang po. Ikinokonekta ko kayo sa aming team. Maaaring may ilang minuto bago sumagot ang ahente.' })
      }
      reply.raw.end()
      return
    }

    if (decision.type === 'agent') {
      // Session is in agent mode — message forwarded silently to agent inbox.
      // No confirmation message here to avoid spam; the initial handoff message
      // already told the customer an agent is handling the conversation.
      send({ type: 'agent_ack' })
      reply.raw.end()
      return
    }

    if (decision.type === 'handoff_returned') {
      send({ type: 'chunk', text: 'Naibalik na po kayo sa aming Mediko Assistant. Paano ko pa kayo matutulungan?' })
      send({ type: 'done', tokens: 0 })
      reply.raw.end()
      return
    }

    // ── 5. AI mode — stream Gemini response ─────────────────
    // Global Gemini free-tier quota guard (RPM/RPD across all channels).
    const quota = consumeAiQuota()
    if (!quota.ok) {
      send({ type: 'chunk', text: throttleMessage(quota.reason) })
      send({ type: 'done', tokens: 0 })
      await saveMessagePair(decision.sessionId, decision.text, null)
      reply.raw.end()
      return
    }

    try {
      const history  = await loadHistory(decision.sessionId)
      const messages = buildMessages({ userMessage: decision.text, history, products: decision.products ?? [], order: decision.order ?? null, channel: 'widget' })

      let fullText    = ''
      let totalTokens = 0

      for await (const event of streamChat(messages)) {
        if (event.type === 'chunk') {
          send({ type: 'chunk', text: event.text })
        } else if (event.type === 'done') {
          fullText    = event.fullText
          totalTokens = event.totalTokens
        }
      }

      await saveMessagePair(decision.sessionId, decision.text, fullText, totalTokens || undefined)

      send({ type: 'done', tokens: totalTokens })
      reply.raw.end()

    } catch (err) {
      fastify.log.error({ err: err.message, stack: err.stack, sessionId: maskId(decision.sessionId) }, 'Chat stream error')
      send({ type: 'error', message: 'May nangyaring mali. Subukan ulit po.' })
      reply.raw.end()
    }
  })


  // GET /api/chat/history/:sessionId
  fastify.get('/history/:sessionId', { schema: historySchema }, async (request, reply) => {
    const { sessionId } = request.params
    const { limit }     = request.query

    const valid = await sessionExists(sessionId)
    if (!valid) return reply.status(404).send({ error: 'Session not found.' })

    const messages = await getFullHistory(sessionId, limit)
    return reply.send({ sessionId, messages })
  })


  /**
   * GET /api/chat/listen/:sessionId
   *
   * Long-lived SSE stream the widget keeps open while it has a session (it
   * also marks the customer online). The server pushes:
   *   { type: 'connected' }                          — stream is live
   *   { type: 'agent_message', message }             — agent reply row
   *   { type: 'agent_typing',  value }               — agent typing on/off
   *   { type: 'ping' }                               — keepalive every 20s
   */
  fastify.get('/listen/:sessionId', async (request, reply) => {
    const { sessionId } = request.params

    const valid = await sessionExists(sessionId)
    if (!valid) return reply.status(404).send({ error: 'Session not found' })

    const corsOrigin = corsOriginFor(request.headers.origin)

    reply.raw.writeHead(200, {
      'Content-Type':                  'text/event-stream',
      'Cache-Control':                 'no-cache, no-transform',
      'Connection':                    'keep-alive',
      'X-Accel-Buffering':             'no',
      'Access-Control-Allow-Origin':   corsOrigin,
      'Access-Control-Allow-Headers':  'Content-Type',
    })

    const raw = reply.raw

    // Send an immediate connected event so the widget knows the stream is live
    raw.write('data: {"type":"connected"}\n\n')

    const announce = () => notifySessionUpdated(sessionId).catch(() => {})
    if (subscribeWidget(sessionId, raw)) announce()

    // Keepalive ping every 20s
    const ping = setInterval(() => {
      try {
        raw.write('data: {"type":"ping"}\n\n')
        // Explicitly flush for Node.js streams behind proxies
        if (typeof raw.flush === 'function') raw.flush()
      } catch { cleanup() }
    }, 20000)

    function cleanup() {
      clearInterval(ping)
      if (unsubscribeWidget(sessionId, raw)) {
        // Widget went offline: replies sent up to now were seen live, so the
        // offline email won't repeat them.
        markCustomerSeen(sessionId).catch(() => {})
        announce()
      }
      try { raw.end() } catch {}
    }

    raw.on('close', cleanup)
    raw.on('error', cleanup)
  })
}
