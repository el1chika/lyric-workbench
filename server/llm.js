import dns from 'node:dns/promises'
import http from 'node:http'
import https from 'node:https'
import { BlockList } from 'node:net'

const blocked = new BlockList()
for (const [network, bits] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
])
  blocked.addSubnet(network, bits, 'ipv4')
for (const [network, bits] of [
  ['::', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['100::', 64],
  ['2001::', 32],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
])
  blocked.addSubnet(network, bits, 'ipv6')

const MAX_LOGS = 50
const llmLogs = []

const cleanLogText = (value) => typeof value === 'string'
  ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim()
  : ''

export function recordLlmLog(entry, apiKey = '') {
  const clean = (value) => {
    const text = cleanLogText(value)
    const secret = cleanLogText(apiKey)
    return (secret ? text.replaceAll(secret, '[redacted]') : text).slice(0, 200)
  }
  const item = {
    id: 'log_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6),
    at: new Date().toISOString(),
    task: clean(entry.task),
    ok: entry.ok,
    phase: clean(entry.phase),
    durationMs: entry.durationMs,
    httpStatus: entry.httpStatus,
    model: clean(entry.model),
    target: clean(entry.target),
    resolvedIp: clean(entry.resolvedIp),
    responseChars: entry.responseChars,
    error: entry.error === undefined ? undefined : clean(entry.error),
  }
  llmLogs.unshift(item)
  if (llmLogs.length > MAX_LOGS) llmLogs.length = MAX_LOGS
  const tag = `[LLM][${item.task}]`
  const target = item.target || '-'
  const parts = [
    item.ok ? 'OK' : 'FAIL',
    `phase=${item.phase}`,
    item.httpStatus ? `status=${item.httpStatus}` : '',
    `time=${item.durationMs}ms`,
    item.model ? `model=${item.model}` : '',
    item.resolvedIp ? `ip=${item.resolvedIp}` : '',
    item.responseChars !== undefined ? `chars=${item.responseChars}` : '',
    `target=${target}`,
    item.error ? `err=${item.error}` : '',
  ].filter(Boolean)
  if (item.ok) console.log(tag, parts.join(' '))
  else console.warn(tag, parts.join(' '))
  return item
}

export function getLlmLogs() {
  return llmLogs
}

export function clearLlmLogs() {
  llmLogs.length = 0
}

export function safeTargetLabel(endpoint) {
  try {
    const u = new URL(endpoint)
    if (!['http:', 'https:'].includes(u.protocol) || !u.host) return 'invalid-url'
    // Vendor-specific path segments may contain credentials. Keep only known API segments.
    const pathname = u.pathname.split('/').map((part) =>
      /^(?:v\d{1,3}(?:beta\d{0,2})?|chat|completions|models)?$/i.test(part) ? part : '[redacted]'
    ).join('/')
    return u.host + pathname
  } catch {
    return 'invalid-url'
  }
}

export function isTimeoutError(err, signal) {
  return (
    Boolean(signal?.aborted) ||
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError' ||
    err?.code === 'UND_ERR_CONNECT_TIMEOUT' ||
    err?.code === 'ETIMEDOUT'
  )
}

// Don't pass through arbitrary upstream data or Node errors that echo user input.
export function describeNetworkError(err) {
  if (err instanceof SyntaxError) return '上游响应不是有效 JSON'
  if (err?.code === 'INVALID_LLM_ENVELOPE') return '上游响应格式无效'
  if (err?.code === 'ERR_INVALID_URL') return '无效的端点地址'
  if (['ENOTFOUND', 'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'ENETUNREACH', 'EHOSTUNREACH',
    'CERT_HAS_EXPIRED', 'ERR_TLS_CERT_ALTNAME_INVALID', 'DEPTH_ZERO_SELF_SIGNED_CERT'].includes(err?.code)) return err.code
  if (['Invalid endpoint', 'Invalid address', 'HTTPS required', 'Response too large',
    '本地 HTTP 端点未开启（需设置环境变量 ALLOW_LOCAL_LLM=true）'].includes(err?.message)) return err.message
  return '请求失败'
}

export function parseLlmEnvelope(raw, field) {
  const data = JSON.parse(raw)
  if ((data?.error !== undefined && data.error !== null) || !Array.isArray(data?.[field])) {
    throw Object.assign(new Error('上游响应格式无效'), { code: 'INVALID_LLM_ENVELOPE' })
  }
  return data
}

export function llmConfig(input, saved) {
  const endpoint = input.endpoint?.trim() || saved.endpoint?.trim() || process.env.LLM_ENDPOINT || ''
  const keyEndpoint = saved.apiKeyEndpoint ?? saved.endpoint
  const apiKey =
    input.apiKey?.trim() ||
    (endpoint === keyEndpoint && saved.apiKey) ||
    (endpoint === process.env.LLM_ENDPOINT && process.env.LLM_API_KEY) ||
    ''
  const model = input.model?.trim() || saved.model || process.env.LLM_MODEL || 'gpt-4o-mini'
  return { endpoint, apiKey, model }
}

export function isLocalLlmAllowed() {
  if (process.env.ALLOW_LOCAL_LLM === 'true') return true
  if (process.env.ALLOW_LOCAL_LLM === 'false') return false
  const host = (process.env.LYRIC_HOST || '127.0.0.1').trim().toLowerCase()
  const isLoopbackBind = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  return isLoopbackBind && !process.env.ADMIN_TOKEN
}

export async function resolveEndpoint(endpoint, signal) {
  const url = new URL(endpoint)
  if (url.username || url.password || url.hash) throw Error('Invalid endpoint')
  const hostname = url.hostname.replace(/^\[|\]$/g, '')
  const isLoopbackHost = hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1'
  const local =
    isLocalLlmAllowed() &&
    url.protocol === 'http:' &&
    isLoopbackHost &&
    /^http:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?=[:/?]|$)/i.test(endpoint)
  if (url.protocol !== 'https:' && !local) {
    if (url.protocol === 'http:' && isLoopbackHost) {
      throw Error('本地 HTTP 端点未开启（需设置环境变量 ALLOW_LOCAL_LLM=true）')
    }
    throw Error('HTTPS required')
  }
  const records = await Promise.race([
    dns.lookup(hostname, { all: true }),
    new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })),
  ])
  if (
    !records.length ||
    records.some(({ address, family }) =>
      local
        ? address !== '127.0.0.1' && address !== '::1'
        : blocked.check(address, family === 6 ? 'ipv6' : 'ipv4')
    )
  )
    throw Error('Invalid address')
  url.pathname = url.pathname.replace(/\/+$/, '')
  if (!url.pathname.endsWith('/chat/completions'))
    url.pathname = url.pathname.replace(/\/$/, '') + '/chat/completions'
  const primary = records.find((r) => r.family === 4) || records[0]
  // The models route carries only record when it rewrites the URL.
  const record = { ...primary }
  if (local && hostname === 'localhost') {
    const alternate = records.find((r) => r.family !== primary.family)
    if (alternate) record.candidates = [primary, alternate]
  }
  return { url, record }
}

// Pin the validated address while keeping the original host for TLS. Never follow redirects.
export function requestReview({ url, record }, key, payload, signal, method = 'POST') {
  return new Promise((resolve, reject) => {
    const transport = url.protocol === 'https:' ? https : http
    const headers = { Authorization: 'Bearer ' + key }
    if (method !== 'GET' && payload !== undefined) headers['Content-Type'] = 'application/json'
    const req = transport.request(
      url,
      {
        method,
        agent: false,
        signal,
        // Try validated loopbacks at TCP connect time, never replay an HTTP request.
        autoSelectFamily: Boolean(record.candidates),
        lookup: (_name, opts, done) =>
          opts && opts.all
            ? done(null, record.candidates || [{ address: record.address, family: record.family }])
            : done(null, record.address, record.family),
        headers,
      },
      (res) => {
        res.on('error', reject)
        if (res.statusCode < 200 || res.statusCode >= 300) {
          resolve({ status: res.statusCode })
          res.destroy()
          return
        }
        let raw = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => {
          raw += chunk
          if (raw.length > 2_000_000) res.destroy(new Error('Response too large'))
        })
        res.on('end', () => resolve({ raw }))
      }
    )
    if (record.candidates) {
      req.once('socket', (socket) => {
        socket.once('connect', () => {
          const connected = record.candidates.find((r) => r.address === socket.remoteAddress)
          if (connected) Object.assign(record, connected)
        })
      })
    }
    req.on('error', reject)
    if (method !== 'GET' && payload !== undefined) req.end(JSON.stringify(payload))
    else req.end()
  })
}
