import assert from 'node:assert/strict'
import test from 'node:test'
import { buildSync } from 'esbuild'

const bundle = buildSync({ entryPoints: ['src/lib/api.ts'], bundle: true, platform: 'node', format: 'esm', write: false })
const api = await import('data:text/javascript;base64,' + Buffer.from(bundle.outputFiles[0].text).toString('base64'))

test('scoped edits, deletion and dictionary send revision zero and expose conflicts', async t => {
  let status = 200
  const requests = []
  t.mock.method(globalThis, 'fetch', async (path, { method, headers }) => {
    requests.push([method, path, headers.get('x-library-rev')])
    return Response.json({ rev: 1, ok: status === 200 }, { status })
  })
  const calls = [() => api.saveSongScoped({ id: 's' }, [], 0), () => api.deleteSongScoped('s', 0), () => api.saveCustomDictApi([], 0)]
  for (const send of calls) await send()
  assert.deepEqual(requests, [['PUT', '/api/songs/s', '0'], ['DELETE', '/api/songs/s', '0'], ['PUT', '/api/custom-dict', '0']])
  for (status of [409, 428]) for (const send of calls) await assert.rejects(send, api.ConflictError)
})

test('expired full save is distinct from offline; logout errors are not success', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json({}, { status: 401 }))
  await assert.rejects(api.persistDB({ rev: 7 }, []), api.AdminRequired)
  fetch.mock.mockImplementation(async () => Response.json({}, { status: 503 }))
  await assert.rejects(api.logoutUser())
  fetch.mock.mockImplementation(async () => { throw Error('offline') })
  await assert.rejects(api.logoutUser())
  assert.equal(await api.persistDB({ rev: 7 }, []), null)
})
