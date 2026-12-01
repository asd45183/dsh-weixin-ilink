/**
 * Self-check for the non-trivial pure logic: state round-trip + 0600 perms,
 * inbound normalization, and session-expiry classification.
 *
 * Run: node test/selfcheck.mjs
 * No framework — plain asserts. Exits 0 on pass, 1 on the first failure.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { createServer } from 'node:http'
import { saveAccount, loadAccount, listAccountIds, registerAccountId, clearAccount, saveContextToken, loadContextToken, recordConversationInbound, listConversations, activeLine, advanceLine, listLines, setActiveLine, resolveWorkspace } from '../src/state.js'
import { normalizeInbound, describeInboundShape, isSessionExpired, isStaleSessionRet } from '../src/transport/ilink.js'
import { chunkText, extractMedia, guessMime, sendMediaFiles } from '../src/outbound.js'
import { aes128EcbDecrypt, aes128EcbEncrypt, assertSafeMediaUrl, buildMediaItem, downloadMedia, mediaAllowlist, paddedSize, parseAesKey } from '../src/media.js'
import { admission, groupAdmission } from '../src/admission.js'
import { singleFlight } from '../src/memo.js'
import { HELP_TEXT, isMentioned, parseCommand, workspaceReply } from '../src/commands.js'
import { readAssistantReply } from '../src/session-reader.js'
import { readPersonaStore, resolveMode, setActiveMode, activeModeFor, buildPersonaBlock } from '../src/persona.js'
import { inferLifeState, lifeBlock } from '../src/life-state.js'
import { planCompanionReply, isCompanionMode } from '../src/human-pace.js'
import { planProactive } from '../src/proactive.js'
import { formatModelList, listModelChoices, resolveModelChoice } from '../src/model-catalog.js'
import { MAX_TRUST_MS, TrustStore, parseTrustDuration } from '../src/trust.js'
import { AgentBridge, sessionIdForLine } from '../src/agent-bridge.js'
import { findSessionDirs, hasSessionFiles, removeSessionDirs } from '../src/session-files.js'
import { clearMessageCache, lookupMessage, messageCacheSize, rememberInbound, rememberOutbound } from '../src/message-cache.js'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-weixin-ilink-'))
process.env.DSH_WEIXIN_OWN_STATE_DIR = tmp

// --- state: round-trip + 0600 + index --------------------------------------
const aid = 'test-bot@im.wechat'
saveAccount(aid, { token: 'tok-abc', baseUrl: 'https://ilinkai.weixin.qq.com', userId: 'u1' })
const loaded = loadAccount(aid)
assert.equal(loaded.token, 'tok-abc')
assert.equal(loaded.userId, 'u1')
const st = fs.statSync(path.join(tmp, 'accounts', `${aid}.json`))
const mode = st.mode & 0o777
assert.equal(mode, 0o600, `credential file must be 0600, got 0o${mode.toString(8)}`)
registerAccountId(aid)
assert.deepEqual(listAccountIds(), [aid])
clearAccount(aid)
assert.equal(loadAccount(aid), null)
assert.deepEqual(listAccountIds(), [])

// account ids become filenames: reject traversal / separators
assert.throws(() => saveAccount('../evil', { token: 'x', baseUrl: 'https://ilinkai.weixin.qq.com' }))
assert.equal(loadAccount('../evil'), null)
assert.equal(loadAccount('a/b'), null)
assert.throws(() => registerAccountId('../evil'))

// --- workspace: configurable agent cwd (and pipeline write boundary) -------
// empty → the state-dir default, created on demand
assert.equal(resolveWorkspace(''), path.join(tmp, 'sessions'))
assert.ok(fs.statSync(path.join(tmp, 'sessions')).isDirectory())
// absolute → used verbatim and created
const wsAbs = path.join(tmp, 'ws-abs')
assert.equal(resolveWorkspace(wsAbs), wsAbs)
assert.ok(fs.statSync(wsAbs).isDirectory())
// blank/whitespace is the default, not a directory named " "
assert.equal(resolveWorkspace('   '), path.join(tmp, 'sessions'))
// ~ expands to the home dir (fake HOME so the test never writes the real one)
const fakeHome = path.join(tmp, 'home')
fs.mkdirSync(fakeHome, { recursive: true })
const realHome = process.env.HOME
process.env.HOME = fakeHome
try {
  assert.equal(resolveWorkspace('~'), fakeHome)
  assert.equal(resolveWorkspace('~/ws-home'), path.join(fakeHome, 'ws-home'))
  assert.ok(fs.statSync(path.join(fakeHome, 'ws-home')).isDirectory())
} finally {
  process.env.HOME = realHome
}
// relative resolves against the process cwd, not the state dir
const cwdBefore = process.cwd()
process.chdir(tmp)
try {
  // compare against process.cwd() itself: macOS resolves /var → /private/var
  assert.equal(resolveWorkspace('ws-rel'), path.join(process.cwd(), 'ws-rel'))
  assert.ok(fs.statSync(path.join(process.cwd(), 'ws-rel')).isDirectory())
} finally {
  process.chdir(cwdBefore)
}
// a file at the path fails loudly; apply() falls back to the default dir
const notADir = path.join(tmp, 'ws-file')
fs.writeFileSync(notADir, 'x')
assert.throws(() => resolveWorkspace(notADir))

// --- normalizeInbound: echo/self skip, text extraction, group vs dm ---------
const accountId = 'bot@im.wechat'
// bot echo → null
assert.equal(normalizeInbound({ from_user_id: accountId, item_list: [{ type: 1, text_item: { text: 'echo' } }] }, accountId), null)
// DM text
const dm = normalizeInbound({ from_user_id: 'wxid_a', message_id: 'm1', context_token: 'ctx', item_list: [{ type: 1, text_item: { text: 'hello' } }] }, accountId)
assert.equal(dm.senderId, 'wxid_a')
assert.equal(dm.conversationId, 'wxid_a')
assert.equal(dm.text, 'hello')
assert.equal(dm.contextToken, 'ctx')
// group: group_id wins as conversation id
const grp = normalizeInbound({ from_user_id: 'wxid_a', group_id: 'room@chatroom', item_list: [{ type: 1, text_item: { text: 'hi' } }] }, accountId)
assert.equal(grp.conversationId, 'room@chatroom')
// media-only (image, no text) → a message carrying the CDN reference
const imgOnly = normalizeInbound({ from_user_id: 'wxid_a', message_id: 'm2', item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'p1' }, aeskey: '00112233445566778899aabbccddeeff' } }] }, accountId)
assert.equal(imgOnly.text, '')
assert.equal(imgOnly.media.length, 1)
assert.equal(imgOnly.media[0].kind, 'image')
assert.equal(imgOnly.media[0].encryptedQueryParam, 'p1')
assert.equal(imgOnly.media[0].aesKeyB64, Buffer.from('00112233445566778899aabbccddeeff', 'hex').toString('base64'))
// file item keeps the peer filename
const fileMsg = normalizeInbound({ from_user_id: 'wxid_a', item_list: [{ type: 4, file_item: { file_name: 'report.pdf', media: { full_url: 'https://novac2c.cdn.weixin.qq.com/c2c/x' } } }] }, accountId)
assert.equal(fileMsg.media[0].kind, 'file')
assert.equal(fileMsg.media[0].filename, 'report.pdf')
assert.equal(fileMsg.media[0].fullUrl, 'https://novac2c.cdn.weixin.qq.com/c2c/x')
// caption + image both survive
const caption = normalizeInbound({ from_user_id: 'wxid_a', item_list: [{ type: 2, image_item: { media: { encrypt_query_param: 'p1' } } }, { type: 1, text_item: { text: 'look' } }] }, accountId)
assert.equal(caption.text, 'look')
assert.equal(caption.media.length, 1)
// an item with neither param nor full_url is not downloadable → dropped, and a
// message with no text + no media still returns null
assert.equal(normalizeInbound({ from_user_id: 'wxid_a', item_list: [{ type: 2, image_item: { media: {} } }] }, accountId), null)

// --- 引用 (quote) messages ---------------------------------------------------
// plain message → no quote at all
assert.equal(dm.quote, null)
// an empty ref_msg is not a quote
assert.equal(normalizeInbound({ from_user_id: 'wxid_a', item_list: [{ type: 1, text_item: { text: 'x' }, ref_msg: {} }] }, accountId).quote, null)
// reply text + the quoted text riding along
const quoted = normalizeInbound({
  from_user_id: 'wxid_a',
  item_list: [{
    type: 1,
    text_item: { text: '这条怎么处理？' },
    ref_msg: { title: '引用了一条消息', msg_id: 'q1', message_item: { type: 1, text_item: { text: '会议纪要初稿已完成。' } } },
  }],
}, accountId)
assert.equal(quoted.text, '这条怎么处理？')
assert.equal(quoted.quote.kind, 'text')
assert.equal(quoted.quote.text, '会议纪要初稿已完成。')
assert.equal(quoted.quote.title, '引用了一条消息')
assert.equal(quoted.quote.messageId, 'q1')
// a quote with no reply text is still a message (silence is the bug being fixed)
const quoteOnly = normalizeInbound({
  from_user_id: 'wxid_a',
  item_list: [{ type: 1, ref_msg: { message_item: { type: 1, text_item: { text: '原话' } } } }],
}, accountId)
assert.notEqual(quoteOnly, null)
assert.equal(quoteOnly.text, '')
assert.equal(quoteOnly.quote.text, '原话')
// the server may replay only an empty shell: type 0 plus ids, no body
const shell = normalizeInbound({
  from_user_id: 'wxid_a',
  item_list: [{ type: 1, text_item: { text: '看这个' }, ref_msg: { message_item: { type: 0, msg_id: 'q2' } } }],
}, accountId)
assert.equal(shell.text, '看这个')
assert.equal(shell.quote.kind, 'unknown')
assert.equal(shell.quote.text, '')
// quoting a picture keeps the kind, so the agent is told what was quoted
const quotedImage = normalizeInbound({
  from_user_id: 'wxid_a',
  item_list: [{ type: 1, text_item: { text: '这张图？' }, ref_msg: { title: '引用了一条消息', message_item: { type: 2, image_item: { media: { encrypt_query_param: 'p9' } } } } }],
}, accountId)
assert.equal(quotedImage.quote.kind, 'image')
// an item with only a quote and nothing else must not vanish
const bareQuote = normalizeInbound({ from_user_id: 'wxid_a', item_list: [{ ref_msg: { title: '引用了一条消息' } }] }, accountId)
assert.notEqual(bareQuote, null)
assert.equal(bareQuote.quote.title, '引用了一条消息')
// the shape log carries types and keys only — never the message text
const shape = describeInboundShape({
  item_list: [{ type: 1, text_item: { text: '不要泄露我' }, ref_msg: { message_item: { type: 0, msg_id: 'q2' } } }],
})
assert.ok(shape.includes('type=1'), shape)
assert.ok(shape.includes('refType=0'), shape)
assert.ok(!shape.includes('不要泄露我'), shape)

// --- quote resolution from the message cache --------------------------------
clearMessageCache()
rememberInbound({ message_id: 'm-1', item_list: [{ type: 1, msg_id: 'i-1', text_item: { text: '原话' } }] })
assert.equal(lookupMessage('i-1').text, '原话') // the item id a shell points at
assert.equal(lookupMessage('m-1').text, '原话') // …and the envelope id
// a bot echo is remembered too: that is how a quoted *reply* is recovered
rememberInbound({ from_user_id: accountId, message_id: 'm-2', item_list: [{ type: 1, msg_id: 'i-2', text_item: { text: '我回的那句' } }] })
assert.equal(lookupMessage('m-2').text, '我回的那句')
assert.equal(lookupMessage('m-2').kind, 'text')
// quoting a picture keeps the kind even though there is no text
rememberInbound({ item_list: [{ type: 2, msg_id: 'i-3', image_item: {} }] })
assert.equal(lookupMessage('i-3').text, '')
assert.equal(lookupMessage('i-3').kind, 'image')
// …and a downloadable picture keeps the CDN reference, so the quote can fetch it
rememberInbound({ item_list: [{ type: 2, msg_id: 'img-1', image_item: { media: { encrypt_query_param: 'p9' }, aeskey: '00112233445566778899aabbccddeeff' } }] })
const cachedImage = lookupMessage('img-1')
assert.equal(cachedImage.kind, 'image')
assert.equal(cachedImage.text, '')
assert.equal(cachedImage.media.encryptedQueryParam, 'p9')
assert.equal(cachedImage.media.aesKeyB64, Buffer.from('00112233445566778899aabbccddeeff', 'hex').toString('base64'))
// a picture the bot sent is remembered by the local file we uploaded
rememberOutbound('out-1', '', { kind: 'image', path: '/tmp/dsh-quote.png' })
assert.equal(lookupMessage('out-1').path, '/tmp/dsh-quote.png')
assert.equal(lookupMessage('out-1').kind, 'image')
// unknown ids and empty ids are misses, not throws
assert.equal(lookupMessage('never-seen'), null)
assert.equal(lookupMessage(''), null)
// a 19-digit id that lost its tail digits to JSON-number precision still resolves
rememberInbound({ item_list: [{ type: 1, msg_id: '7533542692921267000', text_item: { text: '长 id' } }] })
assert.equal(lookupMessage('7533542692921267008').text, '长 id')
assert.equal(lookupMessage('7533542692921267').text, '长 id')
// an ambiguous prefix is a miss, not a guess
rememberInbound({ item_list: [{ type: 1, msg_id: '8888888888881111', text_item: { text: 'a' } }] })
rememberInbound({ item_list: [{ type: 1, msg_id: '8888888888882222', text_item: { text: 'b' } }] })
assert.equal(lookupMessage('888888888888'), null)
// the cache is bounded and evicts oldest-first
for (let i = 0; i < 2100; i += 1) {
  rememberInbound({ item_list: [{ type: 1, msg_id: `bulk-${i}`, text_item: { text: `t${i}` } }] })
}
assert.ok(messageCacheSize() <= 2000, `cache grew to ${messageCacheSize()}`)
assert.equal(lookupMessage('bulk-0'), null)
assert.equal(lookupMessage('bulk-2099').text, 't2099')
clearMessageCache()

// --- session expiry classification -----------------------------------------
assert.equal(isSessionExpired({}, -14, undefined), true)
assert.equal(isSessionExpired({}, undefined, -14), true)
assert.equal(isStaleSessionRet(-2, undefined, 'prepare failed'), true)
assert.equal(isStaleSessionRet(undefined, -2, 'unknown error'), true)
assert.equal(isStaleSessionRet(-2, undefined, 'rate limited'), false) // a real rate limit, not stale session
assert.equal(isSessionExpired({}, 0, 0), false)

// --- context_token cache ----------------------------------------------------
saveContextToken(aid, 'conv-1', 'ctx-1')
assert.equal(loadContextToken(aid, 'conv-1'), 'ctx-1')
assert.equal(loadContextToken(aid, 'conv-unknown'), '')

// --- chunkText: short pass-through, long split, natural boundary -------------
assert.deepEqual(chunkText('', 10), [])
assert.deepEqual(chunkText('short', 10), ['short'])
const long = 'aaa bbb ccc ddd eee fff'
const parts = chunkText(long, 10)
assert.ok(parts.length > 1)
assert.ok(parts.every((p) => p.length <= 10), `every chunk <= 10: ${JSON.stringify(parts)}`)
assert.ok(parts.every((p) => !p.startsWith(' ')), `no chunk starts with a space: ${JSON.stringify(parts)}`)
// hard-cut: unbroken string longer than max
const hard = chunkText('x'.repeat(25), 10)
assert.deepEqual(hard, ['x'.repeat(10), 'x'.repeat(10), 'x'.repeat(5)])

// --- session-reader: settled reply + turn error -----------------------------
const settled = readAssistantReply({
  events: [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'assistant/message', data: { stream: [{ type: 'text-chunks', texts: ['hel', 'lo'] }] } },
    { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } },
  ],
})
assert.equal(settled.text, 'hello')
const errored = readAssistantReply({
  events: [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'turn/end', data: { reason: { kind: 'error', error: { message: 'provider down' } } } },
  ],
})
assert.equal(errored.text, '')
assert.equal(errored.turnError, 'provider down')
// afterSeq filters an older turn
const filtered = readAssistantReply({
  afterSeq: 3,
  events: [
    { seq: 2, type: 'assistant/message', data: { stream: [{ type: 'text-chunks', texts: ['old'] }] } },
    { seq: 4, type: 'assistant/message', data: { stream: [{ type: 'text-chunks', texts: ['new'] }] } },
  ],
})
assert.equal(filtered.text, 'new')

// --- admission: configured list is authoritative; first-contact is opt-in -----
const empty = { senderId: '' }
assert.equal(admission({ allowedSenders: ['a'], firstContact: empty, senderId: 'a' }), 'allow')
assert.equal(admission({ allowedSenders: ['a'], firstContact: empty, senderId: 'b' }), 'deny')
// a configured list disables the first-contact fallback
assert.equal(admission({ allowedSenders: ['a'], firstContact: { senderId: 'z' }, senderId: 'z' }), 'deny')
// empty list: deny by default; first contact only with explicit opt-in
assert.equal(admission({ allowedSenders: [], firstContact: empty, senderId: 'x' }), 'deny')
assert.equal(admission({ allowedSenders: [], firstContact: empty, senderId: 'x', allowFirstContact: true }), 'allow-first')
assert.equal(admission({ allowedSenders: [], firstContact: { senderId: 'x' }, senderId: 'x', allowFirstContact: true }), 'allow')
assert.equal(admission({ allowedSenders: [], firstContact: { senderId: 'x' }, senderId: 'y', allowFirstContact: true }), 'deny')
// undefined list behaves as empty
assert.equal(admission({ allowedSenders: undefined, firstContact: empty, senderId: 'q' }), 'deny')

// --- media: AES-128-ECB, key parsing, padding -------------------------------
const aesKey = crypto.randomBytes(16)
const plaintext = Buffer.from('weixin media payload — 图片', 'utf-8')
const ciphertext = aes128EcbEncrypt(plaintext, aesKey)
assert.equal(ciphertext.length, paddedSize(plaintext.length))
assert.equal(ciphertext.length % 16, 0)
assert.deepEqual(aes128EcbDecrypt(ciphertext, aesKey), plaintext)
assert.equal(paddedSize(0), 16)
assert.equal(paddedSize(16), 32) // PKCS7 always adds a full block
assert.equal(paddedSize(17), 32)

// NIST AES-128 ECB known-answer test (FIPS-197 / SP 800-38A F.1.1):
// the first ciphertext block must match exactly; PKCS7 then adds a full block.
const nistKey = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex')
const nistPlain = Buffer.from('00112233445566778899aabbccddeeff', 'hex')
const nistCipher = aes128EcbEncrypt(nistPlain, nistKey)
assert.equal(nistCipher.subarray(0, 16).toString('hex'), '69c4e0d86a7b0430d8cdb78070b4c55a')
assert.deepEqual(aes128EcbDecrypt(nistCipher, nistKey), nistPlain)

assert.deepEqual(parseAesKey(aesKey.toString('base64')), aesKey) // base64(raw)
assert.deepEqual(parseAesKey(Buffer.from(aesKey.toString('hex'), 'utf-8').toString('base64')), aesKey) // base64(hex)
assert.throws(() => parseAesKey(Buffer.from('short').toString('base64')), /aes_key/i)
assert.throws(() => parseAesKey(Buffer.from('z'.repeat(32), 'utf-8').toString('base64')), /aes_key/i)

// --- media: SSRF allowlist --------------------------------------------------
assert.doesNotThrow(() => assertSafeMediaUrl('https://novac2c.cdn.weixin.qq.com/c2c/download?x=1'))
assert.doesNotThrow(() => assertSafeMediaUrl('https://mmbiz.qpic.cn/a.png'))
assert.throws(() => assertSafeMediaUrl('http://127.0.0.1:8080/steal'), /allowlist/i)
assert.throws(() => assertSafeMediaUrl('http://169.254.169.254/latest/meta-data'), /allowlist/i)
assert.throws(() => assertSafeMediaUrl('https://evil.example.com/x'), /allowlist/i)
assert.throws(() => assertSafeMediaUrl('file:///etc/passwd'), /scheme/i)
assert.throws(() => assertSafeMediaUrl('not a url'), /Unparseable/i)

// --- media: CDN download + decrypt end-to-end (local server) ----------------
const server = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (url.pathname === '/download' && url.searchParams.get('encrypted_query_param') === 'q1') {
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
    res.end(ciphertext)
    return
  }
  res.writeHead(404)
  res.end('no')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const localAllow = new Set(['127.0.0.1'])
const fetched = await downloadMedia({
  cdnBaseUrl: `http://127.0.0.1:${port}`,
  encryptedQueryParam: 'q1',
  aesKeyB64: aesKey.toString('base64'),
  allowlist: localAllow,
})
assert.deepEqual(fetched, plaintext)
// without the test allowlist the same URL is refused before any socket opens
await assert.rejects(
  () => downloadMedia({ cdnBaseUrl: `http://127.0.0.1:${port}`, encryptedQueryParam: 'q1' }),
  /allowlist/i,
)
await assert.rejects(
  () => downloadMedia({ cdnBaseUrl: `http://127.0.0.1:${port}`, encryptedQueryParam: 'missing', allowlist: localAllow }),
  /HTTP 404/,
)
server.close()

// --- media: outbound item shapes --------------------------------------------
const imgItem = buildMediaItem({ mime: 'image/png', filename: 'a.png', encryptedQueryParam: 'ep', aesKeyForApi: 'ak', ciphertextSize: 160, plaintextSize: 150 })
assert.equal(imgItem.type, 2)
assert.equal(imgItem.image_item.media.encrypt_query_param, 'ep')
assert.equal(imgItem.image_item.media.aes_key, 'ak')
assert.equal(imgItem.image_item.media.encrypt_type, 1)
assert.equal(imgItem.image_item.mid_size, 160)
const docItem = buildMediaItem({ mime: 'application/pdf', filename: 'a.pdf', encryptedQueryParam: 'ep', aesKeyForApi: 'ak', ciphertextSize: 160, plaintextSize: 150 })
assert.equal(docItem.type, 4)
assert.equal(docItem.file_item.file_name, 'a.pdf')
assert.equal(docItem.file_item.len, '150')
const forced = buildMediaItem({ mime: 'image/png', filename: 'a.png', encryptedQueryParam: 'ep', aesKeyForApi: 'ak', ciphertextSize: 1, plaintextSize: 1, forceFile: true })
assert.equal(forced.type, 4)

assert.equal(guessMime('x.PNG'), 'image/png')
assert.equal(guessMime('x.pdf'), 'application/pdf')
assert.equal(guessMime('x.unknown'), 'application/octet-stream')

// --- media: MEDIA: tag extraction ------------------------------------------
const extracted = extractMedia('先看图\nMEDIA:/tmp/pic.png\n再回复')
assert.deepEqual(extracted.paths, ['/tmp/pic.png'])
assert.equal(extracted.text, '先看图\n再回复')
assert.deepEqual(extractMedia('MEDIA:`/tmp/a b.png` ok').paths, ['/tmp/a b.png'])
assert.deepEqual(extractMedia('MEDIA:"/tmp/a.png"').paths, ['/tmp/a.png'])
assert.deepEqual(extractMedia('MEDIA:/tmp/a.png MEDIA:/tmp/a.png').paths, ['/tmp/a.png'])
assert.deepEqual(extractMedia('no tags here'), { paths: [], text: 'no tags here' })
assert.deepEqual(extractMedia('').paths, [])

// --- media: sendMediaFiles skips missing paths instead of throwing ----------
const mediaSend = await sendMediaFiles({
  baseUrl: 'http://127.0.0.1:1',
  token: 't',
  cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com/c2c',
  to: 'conv',
  paths: [path.join(tmp, 'does-not-exist.png')],
  warn: () => {},
})
assert.equal(mediaSend.sent, 0)
assert.equal(mediaSend.skipped.length, 1)

// --- media: allowlist merges config hosts without widening the built-ins ----
const allow = mediaAllowlist(['CDN.Example.com', 'https://mirror.example.net/x'])
assert.equal(allow.has('novac2c.cdn.weixin.qq.com'), true, 'built-in host kept')
assert.equal(allow.has('cdn.example.com'), true, 'bare host lowercased and added')
assert.equal(allow.has('mirror.example.net'), true, 'URL entry reduced to its host')
assert.equal(allow.has('evil.example'), false)
assert.throws(() => assertSafeMediaUrl('https://evil.example/x', allow), /not in the WeChat CDN allowlist/)
assert.doesNotThrow(() => assertSafeMediaUrl('https://cdn.example.com/x', allow))
assert.throws(() => assertSafeMediaUrl('ftp://novac2c.cdn.weixin.qq.com/x'), /scheme/)

// --- commands: parse + mention + help ---------------------------------------
assert.deepEqual(parseCommand('/help'), { name: 'help', arg: '' })
assert.deepEqual(parseCommand('  /CANCEL  '), { name: 'cancel', arg: '' })
assert.deepEqual(parseCommand('/remind 10m 喝水'), { name: 'remind', arg: '10m 喝水' })
assert.deepEqual(parseCommand('/models'), { name: 'models', arg: '' })
assert.deepEqual(parseCommand('/workspace'), { name: 'workspace', arg: '' })
assert.deepEqual(parseCommand('/workspace ~/x'), { name: 'workspace', arg: '~/x' })
assert.equal(parseCommand('hello /help'), null)
assert.equal(parseCommand(''), null)
assert.equal(isMentioned('@bot 在吗'), true)
assert.equal(isMentioned('  @小鲸 看看'), true)
assert.equal(isMentioned('在吗 @bot'), false)
assert.ok(HELP_TEXT.includes('/cancel') && HELP_TEXT.includes('/help'))
assert.ok(HELP_TEXT.includes('/workspace'))

// --- /workspace reply: echo only, never a switch ----------------------------
{
  // same path: one echo line and the how-to-switch hint, no duplicate
  const same = workspaceReply('/ws/a', '/ws/a')
  const sameLines = same.split('\n')
  assert.equal(sameLines[0], '工作区：/ws/a')
  assert.equal(sameLines.filter((line) => line.startsWith('配置值：')).length, 0)
  assert.ok(sameLines.some((line) => line.startsWith('切换：')))
  // stale line after a config change: both paths surface, plus the /new remedy
  const stale = workspaceReply('/old/ws', '/new/ws')
  assert.match(stale, /工作区：\/old\/ws/)
  assert.match(stale, /配置值：\/new\/ws（发 \/new 后新会话线才用它）/)
  // nothing in the reply offers to change anything
  for (const text of [same, stale]) {
    assert.doesNotMatch(text, /已切换|切换为|done|saved/i)
  }
}

// --- group admission --------------------------------------------------------
assert.equal(groupAdmission({ groupChatEnabled: false, allowedGroups: [], groupId: 'g1' }), 'deny')
assert.equal(groupAdmission({ groupChatEnabled: true, allowedGroups: [], groupId: 'g1' }), 'allow')
assert.equal(groupAdmission({ groupChatEnabled: true, allowedGroups: ['g1'], groupId: 'g1' }), 'allow')
assert.equal(groupAdmission({ groupChatEnabled: true, allowedGroups: ['g1'], groupId: 'g2' }), 'deny')

// --- singleFlight: concurrent callers share one open, and it is retried later --
{
  const map = new Map()
  let opens = 0
  let release
  const gate = new Promise((r) => { release = r })
  const open = async () => { opens += 1; await gate; return 'v' }
  const a = singleFlight(map, 'k', open)
  const b = singleFlight(map, 'k', open)
  await new Promise((r) => setTimeout(r, 0)) // let the deferred open start
  assert.equal(opens, 1, 'only one open while in flight')
  release()
  assert.deepEqual(await Promise.all([a, b]), ['v', 'v'])
  assert.equal(map.size, 0, 'map entry cleared after settle')
  const c = singleFlight(map, 'k', async () => 'w')
  assert.equal(await c, 'w', 'a later call opens again')
}


// --- persona modes ----------------------------------------------------------
const modes = readPersonaStore(tmp)
assert.ok(modes.length >= 2)
assert.equal(resolveMode(modes, 'no-such-mode').id, 'default')
setActiveMode(tmp, 'acct', 'conv', 'girlfriend')
assert.equal(activeModeFor(tmp, 'acct', 'conv', 'default'), 'girlfriend')
assert.match(buildPersonaBlock(resolveMode(modes, 'girlfriend')), /<weixin_persona/u)
assert.equal(isCompanionMode(resolveMode(modes, 'girlfriend')), true)
assert.equal(isCompanionMode(resolveMode(modes, 'default')), false)

// --- life state -------------------------------------------------------------
const life = inferLifeState({ now: new Date('2026-10-28T23:00:00+08:00').getTime(), prior: null, bond: { lastMessageAt: Date.now() - 3_600_000, msgsToday: 5 } })
assert.ok(life.energy >= 5 && life.energy <= 100)
assert.match(lifeBlock(life), /<weixin_life>/u)

// --- companion pacing -------------------------------------------------------
const companionPace = planCompanionReply({ text: '第一句。第二句。第三句。第四句。', mode: { id: 'friend' }, life: { energy: 40 }, config: {}, rng: () => 0.5 })
assert.ok(companionPace.delayMs > 0)
assert.ok(companionPace.bubbles.length >= 1)
const plainPace = planCompanionReply({ text: 'hello', mode: { id: 'default' }, config: {} })
assert.equal(plainPace.delayMs, 0)
assert.deepEqual(plainPace.bubbles, ['hello'])

// --- proactive decision -----------------------------------------------------
const now = Date.now()
assert.equal(planProactive({ now, state: null, lastInboundAt: now - 10 * 3_600_000, config: { proactiveEnabled: false } }).fire, false)
const fire = planProactive({
  now, state: null, lastInboundAt: now - 10 * 3_600_000,
  config: { proactiveEnabled: true, proactiveMinGapMinutes: 180, proactiveMaxPerDay: 3, proactiveWindowStart: '00:00', proactiveWindowEnd: '23:59' },
  rng: () => 0,
})
assert.equal(fire.fire, true)

// --- conversation activity + session lines ---------------------------------
recordConversationInbound('acct2', 'conv2', now)
assert.equal(listConversations().some((row) => row.accountId === 'acct2' && row.conversationId === 'conv2'), true)
recordConversationInbound('acct2', 'group@chatroom', now, true)
assert.equal(listConversations().find((row) => row.conversationId === 'group@chatroom')?.isGroup, true)
assert.equal(activeLine('acct2', 'conv2'), 0)
assert.equal(advanceLine('acct2', 'conv2'), 1)
assert.equal(activeLine('acct2', 'conv2'), 1)
assert.deepEqual(listLines('acct2', 'conv2'), [0, 1])
assert.equal(setActiveLine('acct2', 'conv2', 0), 0)
assert.equal(activeLine('acct2', 'conv2'), 0)


// --- model catalog / /model argument resolution ----------------------------
const fakeLlm = {
  listProviders: () => [{ id: 'p1', name: 'Provider One' }, { id: 'bad', name: 'Broken' }],
  async listModels(id) {
    if (id === 'bad') throw new Error('offline')
    return [{ id: 'alpha', name: 'Alpha' }, { id: 'beta', name: 'Beta' }]
  },
}
const choices = await listModelChoices(fakeLlm)
assert.deepEqual(choices.map(choice => `${choice.provider}/${choice.id}`), ['p1/alpha', 'p1/beta'])
assert.equal(resolveModelChoice(choices, '2').ok && resolveModelChoice(choices, '2').choice.id, 'beta')
assert.equal(resolveModelChoice(choices, 'p1/alpha').ok && resolveModelChoice(choices, 'p1/alpha').choice.id, 'alpha')
assert.equal(resolveModelChoice(choices, 'Alpha').ok && resolveModelChoice(choices, 'Alpha').choice.id, 'alpha')
assert.equal(resolveModelChoice(choices, 'missing').ok, false)
assert.match(formatModelList(choices, { provider: 'p1', model: 'beta' }), /当前模型：p1\/beta/u)


// --- AgentBridge model switching -------------------------------------------
{
  const fakeAgent = {
    session: {
      id: 'session-test',
      header: { cwd: '/recorded/workspace' },
      requestHeader: () => ({ config: { provider: 'p1', model: 'alpha' } }),
    },
  }
  const calls = []
  const fakeCtx = {
    get: (name) => name === 'sessionController'
      ? { selectModel: async (request) => { calls.push(request); return { selected: { provider: request.provider, model: request.model } } } }
      : name === 'commands'
        ? { execute: async (agent, line) => { calls.push({ agent, line }); return { result: { kind: 'success', text: 'Compacted 2 items.' } } } }
        : undefined,
  }
  const bridge = new AgentBridge({ ctx: fakeCtx, cwd: '/tmp' })
  bridge.sessions.set(AgentBridge.keyOf('acct', 'conv', 0), {
    agent: fakeAgent, handle: {}, busy: Promise.resolve(),
  })
  assert.deepEqual(bridge.modelFor('acct', 'conv'), { provider: 'p1', model: 'alpha' })
  const selected = await bridge.selectModel('acct', 'conv', { provider: 'p1', model: 'beta' })
  assert.deepEqual(selected, { provider: 'p1', model: 'beta' })
  assert.deepEqual(calls[0], { sessionId: 'session-test', provider: 'p1', model: 'beta' })
  assert.deepEqual(bridge.modelFor('acct', 'conv'), { provider: 'p1', model: 'beta' })
  const compacted = await bridge.compact('acct', 'conv')
  assert.equal(compacted.kind, 'success')
  assert.equal(compacted.text, 'Compacted 2 items.')
  assert.equal(calls.at(-1).line, '/compact')
  const forwarded = await bridge.forwardCommand('acct', 'conv', '/plan')
  assert.equal(forwarded.kind, 'success')
  assert.equal(calls.at(-1).line, '/plan')
  // /workspace echoes the line's recorded cwd; the configured value is the
  // fallback before a session exists (and the "configured" line in the reply).
  assert.equal(bridge.configuredWorkspace(), '/tmp')
  assert.equal(bridge.workspaceFor('acct', 'conv'), '/recorded/workspace')
  assert.equal(bridge.workspaceFor('acct', 'no-session-yet'), '/tmp')
}


// --- session files: locate and delete exactly one session's directories -----
{
  const root = path.join(tmp, 'sessions-root')
  const project = path.join(root, '--Users-mrd-proj--')
  const doomed = path.join(project, 'weixin-a--3')
  fs.mkdirSync(doomed, { recursive: true })
  fs.writeFileSync(path.join(doomed, 'session.lock'), 'x')
  assert.deepEqual(findSessionDirs('weixin-a--3', root), [doomed])
  assert.equal(hasSessionFiles('weixin-a--3', root), true)
  assert.equal(hasSessionFiles('weixin-a--4', root), false)
  // a traversal-shaped id resolves to nothing, so it can never delete a project
  assert.deepEqual(findSessionDirs('../proj', root), [])
  assert.deepEqual(removeSessionDirs('..', root), [])
  assert.deepEqual(removeSessionDirs('', root), [])
  assert.deepEqual(removeSessionDirs('weixin-a--3', root), [doomed])
  assert.equal(fs.existsSync(project), true, 'the project directory itself survives')
  assert.equal(hasSessionFiles('weixin-a--3', root), false)
  assert.deepEqual(removeSessionDirs('weixin-a--3', root), [], 'deleting twice is a no-op')
}

// --- session lines: auto-archive on leave, delete advances the active line --
{
  const calls = []
  const lifecycle = {
    archive: async (id) => calls.push(['archive', id]),
    unarchive: async (id) => calls.push(['unarchive', id]),
    forget: async (id) => calls.push(['forget', id]),
    removeFiles: async (id) => { calls.push(['remove', id]); return ['/tmp/session'] },
  }
  const bridge = new AgentBridge({ ctx: { get: () => undefined }, cwd: '/tmp', sessionLifecycle: lifecycle })
  const lineId = (line) => sessionIdForLine('acct-line', 'conv-line', line)

  const cleared = await bridge.clear('acct-line', 'conv-line')
  assert.equal(cleared.cleared, true)
  assert.equal(cleared.line, 1, 'a new line is the next number')
  assert.deepEqual(calls[0], ['archive', lineId(0)], 'the left line is archived')

  calls.length = 0
  const used = await bridge.useLine('acct-line', 'conv-line', 0)
  assert.equal(used.used, true)
  assert.deepEqual(calls, [['archive', lineId(1)], ['unarchive', lineId(0)]])
  assert.equal(bridge.lines('acct-line', 'conv-line').active, 0)

  calls.length = 0
  const deleted = await bridge.deleteLine('acct-line', 'conv-line', 0)
  assert.equal(deleted.deleted, true)
  assert.equal(deleted.sessionId, lineId(0))
  assert.equal(deleted.active, 1, 'deleting the active line advances it')
  assert.deepEqual(calls, [['forget', lineId(0)], ['remove', lineId(0)]])
  assert.deepEqual(deleted.removed, ['/tmp/session'])
  assert.equal((await bridge.deleteLine('acct-line', 'conv-line', 9)).deleted, false, 'out-of-range line')

  // autoArchive: false keeps archive state untouched
  const quiet = []
  const plain = new AgentBridge({
    ctx: { get: () => undefined },
    cwd: '/tmp',
    autoArchive: false,
    sessionLifecycle: { archive: async (id) => quiet.push(id) },
  })
  await plain.clear('acct-quiet', 'conv-quiet')
  assert.deepEqual(quiet, [])
}

// --- timed approval trust --------------------------------------------------
assert.equal(parseTrustDuration('10m').ok, true)
assert.equal(parseTrustDuration('10m').ms, 10 * 60_000)
assert.equal(parseTrustDuration('1h').ms, 60 * 60_000)
assert.equal(parseTrustDuration('30').ms, 30 * 60_000)
assert.equal(parseTrustDuration('0').ok, false)
assert.equal(parseTrustDuration(String(MAX_TRUST_MS / 60_000 + 1)).ok, false)
const trust = new TrustStore()
trust.grant('k', 60_000, 1000)
assert.equal(trust.active('k', 1001), true)
assert.equal(trust.remainingMs('k', 1001), 59_999)
assert.equal(trust.active('k', 61_001), false)
assert.equal(trust.remainingMs('k', 61_001), 0)

fs.rmSync(tmp, { recursive: true, force: true })
console.log('selfcheck OK')