/**
 * agent.js - REST API for the Shopify-embedded agent inbox.
 * Registered at /api/agent. Every route requires a gateway-issued agent JWT.
 * `sessions` / `settings` / `isOnline` are injectable for tests.
 */
import * as realSessions from '../services/sessionService.js'
import * as realSettings from '../services/settingsService.js'
import { isOnline as presenceIsOnline } from '../services/agentService.js'
import { toConversation } from '../services/conversationView.js'
import { readPhoto } from '../services/photoStore.js'

const { stripAgentPrefix } = realSessions

export { toConversation }

const DAYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun']
const HHMM = '^([01]\\d|2[0-3]):[0-5]\\d$'
const dayShape = {
  type: 'object', required: ['open', 'start', 'end'], additionalProperties: false,
  properties: { open: { type: 'boolean' }, start: { type: 'string', pattern: HHMM }, end: { type: 'string', pattern: HHMM } }
}
const settingsSchema = {
  body: {
    type: 'object', additionalProperties: false,
    properties: {
      unansweredMinutes: { type: 'integer', minimum: 1, maximum: 240 },
      widgetTexts: {
        type: 'object', additionalProperties: false,
        properties: { bubble: { type: 'string', maxLength: 200 }, greeting: { type: 'string', maxLength: 300 } }
      },
      businessHours: {
        type: 'object', additionalProperties: false,
        properties: {
          enabled: { type: 'boolean' },
          timezone: { type: 'string', minLength: 1, maxLength: 64 },
          awayMessage: { type: 'string', maxLength: 1000 },
          hours: { type: 'object', additionalProperties: false, properties: Object.fromEntries(DAYS.map(d => [d, dayShape])) }
        }
      }
    }
  }
}

export default async function agentRoutes(fastify, opts = {}) {
  const sessions = opts.sessions || realSessions
  const settings = opts.settings || realSettings
  const isOnline = opts.isOnline || presenceIsOnline

  fastify.addHook('onRequest', fastify.requireAgent)

  fastify.get('/conversations', {
    schema: { querystring: { type: 'object', properties: {
      status: { type: 'string', enum: ['open', 'unanswered', 'closed'] },
      q: { type: 'string', maxLength: 100 },
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      before: { type: 'string', maxLength: 40 }
    } } }
  }, async (request) => {
    const rows = await sessions.listConversations(request.query)
    return { conversations: rows.map(r => toConversation(r, isOnline(r.id))) }
  })

  // A customer photo from any chat (agents only; Gateway shows it as a blob).
  fastify.get('/photo/:id', {
    schema: { params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } } }
  }, async (request, reply) => {
    const meta = await (sessions.findPhoto || realSessions.findPhoto)(request.params.id)
    const photo = meta && (await readPhoto(meta.id, meta.ext))
    if (!photo) return reply.status(404).send({ error: 'Photo not found' })
    return reply
      .header('Content-Type', photo.mime)
      .header('Cache-Control', 'private, max-age=86400')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .send(photo.body)
  })

  fastify.get('/conversations/:id', async (request, reply) => {
    const row = await sessions.getSession(request.params.id)
    if (!row) return reply.status(404).send({ error: 'Conversation not found' })
    const history = await sessions.getFullHistory(row.id)
    const messages = history.map(m =>
      (m.role === 'agent' || m.role === 'assistant') ? { ...m, content: stripAgentPrefix(m.content) } : m)
    return { conversation: toConversation(row, isOnline(row.id)), messages }
  })

  async function currentSettings() {
    return {
      businessHours: await settings.getBusinessHours(),
      unansweredMinutes: await settings.getUnansweredMinutes(),
      widgetTexts: await settings.getWidgetTexts()
    }
  }

  // Counts for the Gateway Home dashboard.
  fastify.get('/stats', async () => {
    const [counts, bh] = await Promise.all([sessions.countConversations(), settings.getBusinessHours()])
    return { open: counts.open, unanswered: counts.unanswered, officeHoursEnabled: bh?.enabled === true }
  })

  fastify.get('/settings', async () => currentSettings())

  fastify.put('/settings', { schema: settingsSchema }, async (request) => {
    const { businessHours, unansweredMinutes, widgetTexts } = request.body || {}
    if (businessHours !== undefined) {
      const cur = (await settings.getBusinessHours()) || {}
      await settings.saveBusinessHours({ ...cur, ...businessHours, hours: { ...cur.hours, ...businessHours.hours } })
    }
    if (unansweredMinutes !== undefined) await settings.saveUnansweredMinutes(unansweredMinutes)
    if (widgetTexts !== undefined) await settings.saveWidgetTexts({ ...(await settings.getWidgetTexts()), ...widgetTexts })
    return currentSettings()
  })
}
