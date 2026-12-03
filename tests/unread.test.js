import test from 'node:test'
import assert from 'node:assert/strict'
import { isUnread, getFullHistory, messageFromRow } from '../src/services/sessionService.js'
import { toConversation } from '../src/services/conversationView.js'

test('isUnread: customer wrote after the last time an agent opened the chat', () => {
  assert.equal(isUnread({ last_customer_at: '2026-11-12 01:00:00', agent_seen_at: null }), true)
  assert.equal(isUnread({ last_customer_at: '2026-11-12 01:00:00', agent_seen_at: '2026-11-12 01:00:05' }), false)
  assert.equal(isUnread({ last_customer_at: '2026-11-12 01:10:00', agent_seen_at: '2026-11-12 01:00:05' }), true)
  assert.equal(isUnread({ last_customer_at: null, agent_seen_at: null }), false)
})

test('toConversation exposes unread separately from unanswered', () => {
  const row = { id: 's', status: 'open', last_customer_at: '2026-11-12 01:00:00', last_agent_at: null, agent_seen_at: '2026-11-12 01:00:05' }
  const c = toConversation(row, false)
  assert.equal(c.unread, false)
  assert.equal(c.unanswered, true)
})

test('getFullHistory selects meta so previews come back with history', async () => {
  let sql = ''
  await getFullHistory('s', 50, { run: async (q) => { sql = q; return [] } })
  assert.match(sql, /\bmeta\b/)
})

test('messageFromRow lifts meta.preview and drops raw meta', () => {
  const p = { url: 'https://store.mediko.ph/products/x', title: 'X' }
  assert.deepEqual(messageFromRow({ id: 1, role: 'agent', content: 'hi', created_at: 't', meta: { preview: p } }),
    { id: 1, role: 'agent', content: 'hi', created_at: 't', preview: p, hidePreview: false, image: null })
  assert.deepEqual(messageFromRow({ id: 2, role: 'user', content: 'yo', created_at: 't', meta: null }),
    { id: 2, role: 'user', content: 'yo', created_at: 't', preview: null, hidePreview: false, image: null })
  assert.equal(messageFromRow({ id: 3, role: 'agent', content: 'z', created_at: 't', meta: '{"preview":{"url":"u","title":"T"}}' }).preview.title, 'T')
})

test('messageFromRow lifts meta.hidePreview (customer removed the link card)', () => {
  assert.equal(messageFromRow({ id: 1, role: 'user', content: 'x', created_at: 't', meta: { hidePreview: true } }).hidePreview, true)
  assert.equal(messageFromRow({ id: 2, role: 'user', content: 'x', created_at: 't', meta: null }).hidePreview, false)
})

test('agentMessagesToEmail: latest 20 only, after the customer last saw the chat', async () => {
  const { agentMessagesToEmail } = await import('../src/services/sessionService.js')
  let sql = ''
  const out = await agentMessagesToEmail('s', { run: async (q) => { sql = q.replace(/\s+/g, ' '); return [{ content: 'a' }, { content: 'b' }] } })
  assert.deepEqual(out, ['a', 'b'])
  assert.match(sql, /customer_seen_at/)
  assert.match(sql, /ORDER BY m\.seq DESC LIMIT 20/)
  assert.match(sql, /ORDER BY latest\.seq ASC/)
})
