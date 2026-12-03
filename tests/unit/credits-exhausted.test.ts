import { afterEach, describe, expect, test, vi } from 'vitest'

vi.mock('../../src/lib/auth.js', () => ({
  getAccessToken: vi.fn(async () => '<fixture-access-token>'),
}))

import { PlatformAPIClient } from '../../src/lib/api.js'
import { explainCreditsExhausted, resetCreditsExhaustedExplanation } from '../../src/lib/credits-exhausted.js'
import { findGuidance } from '../../src/lib/error-guidance/match.js'

const exhausted = { error: 'CREDITS_EXHAUSTED', message: 'This workspace has run out of credits.', recovery: ['top_up'] }

function reply(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

describe('out-of-credits explanation (#3502)', () => {
  afterEach(() => {
    resetCreditsExhaustedExplanation()
    vi.restoreAllMocks()
  })

  test('PublicAPI 402 CREDITS_EXHAUSTED resolves to E259 guidance', () => {
    expect(findGuidance({ status: 402, serverCode: 'CREDITS_EXHAUSTED' })?.code).toBe('E259')
  })

  test('any command request that gets the 402 explains it once and leaves the body for the command', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => reply(402, exhausted))
    const client = new PlatformAPIClient('https://example.test/public', 'paying-workspace')

    const first = await client.requestPublicApi('/v4/data/knowledge-base/reindex', { method: 'POST', body: {} })
    await client.requestPublicApi('/v4/data/knowledge-base/reindex', { method: 'POST', body: {} })

    expect(stderr).toHaveBeenCalledTimes(1)
    const text = String(stderr.mock.calls[0][0])
    expect(text).toContain('This workspace has run out of credits.')
    expect(text).toContain('top up credits or upgrade the plan in the Admin Portal')
    expect(text).toContain('Error code: E259')
    expect(first.status).toBe(402)
    expect(await first.json()).toEqual(exhausted)
  })

  test('JSON output keeps stderr for its envelope', async () => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await explainCreditsExhausted(reply(402, exhausted), ['kb', 'upload', 'a.pdf', '--format', 'json'])).toBe(true)
    expect(stderr).not.toHaveBeenCalled()
  })

  test.each([
    ['another 402', reply(402, { error: 'PAYMENT_REQUIRED' })],
    ['a 402 without JSON', new Response('nope', { status: 402 })],
    ['a 403 with the same code', reply(403, exhausted)],
    ['a success', reply(200, exhausted)],
  ])('stays quiet for %s', async (_label, response) => {
    const stderr = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(await explainCreditsExhausted(response, [])).toBe(false)
    expect(stderr).not.toHaveBeenCalled()
  })
})
