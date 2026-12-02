import test from 'node:test'
import assert from 'node:assert/strict'
import Fastify from 'fastify'
import jwt from 'jsonwebtoken'
import chatRoutes from '../src/routes/chat.js'
import { verifyCustomerTicket } from '../src/services/agentAuth.js'
import { findOrCreateCustomerSession } from '../src/services/sessionService.js'

const S = 'x'.repeat(40)
const ticket = (claims = {}, opts = {}) =>
  jwt.sign({ name: 'Ma. Lorna Bernardo', email: 'lorna@example.com', phone: '09171234567', ...claims }, S, {
    algorithm: 'HS256', issuer: 'mediko-gateway', audience: 'mediko-chat-customer', subject: 'customer:123', expiresIn: 120, ...opts
  })

test('verifyCustomerTicket accepts a gateway customer ticket', () => {
  assert.deepEqual(verifyCustomerTicket(ticket(), S), { customerKey: 'customer:123', name: 'Ma. Lorna Bernardo', email: 'lorna@example.com', phone: '09171234567' })
})

test('verifyCustomerTicket rejects agent tokens, bad subjects, long-lived and expired tickets', () => {
  assert.equal(verifyCustomerTicket(jwt.sign({}, S, { issuer: 'mediko-gateway', audience: 'mediko-chat', subject: 'customer:1', expiresIn: 60 }), S), null)
  assert.equal(verifyCustomerTicket(ticket({}, { subject: '123' }), S), null)
  assert.equal(verifyCustomerTicket(ticket({}, { subject: 'customer:abc' }), S), null)
  assert.equal(verifyCustomerTicket(ticket({}, { expiresIn: 3600 }), S), null)
  const now = Math.floor(Date.now() / 1000)
  const expired = jwt.sign({ sub: 'customer:123', iat: now - 60, exp: now - 5 }, S, { algorithm: 'HS256', issuer: 'mediko-gateway', audience: 'mediko-chat-customer' })
  assert.equal(verifyCustomerTicket(expired, S), null)
  assert.equal(verifyCustomerTicket(ticket(), 'y'.repeat(40)), null)
  assert.equal(verifyCustomerTicket(ticket(), 'short'), null)
  assert.equal(verifyCustomerTicket(undefined, S), null)
})

test('findOrCreateCustomerSession reuses the customer’s session and refreshes contact details', async () => {
  const calls = []
  const id = await findOrCreateCustomerSession(
    { customerKey: 'customer:123', name: 'Lorna', email: 'new@example.com', phone: '' },
    { one: async (sql, params) => { calls.push(['one', params]); return { id: 'sess-1' } }, run: async (sql, params) => { calls.push(['run', params]) } }
  )
  assert.equal(id, 'sess-1')
  assert.deepEqual(calls[0], ['one', ['customer:123']])
  assert.deepEqual(calls[1], ['run', ['Lorna', 'new@example.com', '', 'sess-1']])
})

test('POST /customer-session: 401 without a valid ticket, the one session with it', async () => {
  process.env.CHAT_AGENT_SECRET = S
  const seen = []
  const app = Fastify()
  await app.register(chatRoutes, { prefix: '/api/chat', findOrCreateCustomerSession: async (c) => { seen.push(c); return 'sess-1' } })
  const post = (auth, payload = { source: 'app' }) => app.inject({ method: 'POST', url: '/api/chat/customer-session', headers: auth ? { authorization: auth } : {}, payload })

  assert.equal((await post()).statusCode, 401)
  assert.equal((await post('Bearer nope')).statusCode, 401)
  const res = await post(`Bearer ${ticket({ phone: '+63 917 123 4567' })}`)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.json(), { sessionId: 'sess-1' })
  assert.equal(seen[0].customerKey, 'customer:123')
  assert.equal(seen[0].email, 'lorna@example.com')
  assert.deepEqual(seen[0].metadata, { source: 'app', signedIn: true })
  await app.close()
})
