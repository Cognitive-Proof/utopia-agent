import assert from 'node:assert/strict'
import { test } from 'node:test'

import { isPublicAddress, pageText, readUrl, send } from '../src/web.ts'

test('addresses that a model may not visit', async () => {
  for (const url of ['http://localhost:4121', 'localhost', '127.0.0.1', 'https://[::1]/', 'https://2130706433/', 'https://0x7f.1/', 'https://10.0.0.1', 'https://example.com:8443', 'https://a:b@example.com', 'file:///etc/passwd', 'ftp://example.com', 'https://printer.local', 'https://metadata.google.internal', 'https://app.localhost', '', 'https://']) {
    assert.throws(() => readUrl(url), url)
  }
  assert.equal(readUrl('http://Example.com/a#b').href, 'https://example.com/a')
  for (const [address, family, ok] of [['127.0.0.1', 4, false], ['169.254.169.254', 4, false], ['192.168.1.1', 4, false], ['100.64.0.1', 4, false], ['8.8.8.8', 4, true], ['::1', 6, false], ['fd00::1', 6, false], ['fe80::1', 6, false], ['::ffff:127.0.0.1', 6, false], ['64:ff9b::7f00:1', 6, false], ['2002:7f00:1::', 6, false], ['2606:4700::1111', 6, true]] as const) {
    assert.equal(isPublicAddress(address, family), ok, address)
  }
  // A public name for this computer: refused at the moment of connecting
  await assert.rejects(send(new URL('https://localhost/'), { hosts: {} }), (error: any) => error.cause?.code === 'EPRIVATE')
})

test('a page as text, also one made to be slow', () => {
  assert.equal(pageText('<head><title>x</title></head><script>bad()</script><p>Hello   <b>you</b><p><a href="/a">A</a>', new URL('https://e.com/')), 'Hello you\nA (https://e.com/a)')
  const begin = Date.now()
  pageText('<script>'.repeat(60_000), new URL('https://e.com/'))
  assert.ok(Date.now() - begin < 2000)
})
