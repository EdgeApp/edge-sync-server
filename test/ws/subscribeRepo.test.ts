import { expect } from 'chai'
import { GetStoreResponse } from 'edge-sync-client'
import { after, afterEach, before, beforeEach, describe, it } from 'mocha'
import WebSocket from 'ws'

import { makeWsServer } from '../../src/ws-server'
import { knownFailure } from '../util/known-failure'
import {
  ListeningServer,
  makeSyncKey,
  makeTestSyncServer,
  replicate
} from '../util/sync-server-kit'
import { delay, makeEdgeBox } from '../utils'

const missedChangesIssue =
  'https://github.com/EdgeApp/edge-sync-server/issues/97'
const noAnswerIssue = 'https://github.com/EdgeApp/edge-sync-server/issues/96'

/** How long to wait for an answer, an update, and an update too many. */
const REPLY_TIMEOUT = 2000
const UPDATE_TIMEOUT = 2000
const QUIET_TIME = 500

const text1 = makeEdgeBox('first text')
const text2 = makeEdgeBox('second text')
const text3 = makeEdgeBox('third text')

interface TestClient {
  request: (method: string, params: object) => Promise<any>

  /** The next update, which must come in time. */
  nextUpdate: () => Promise<GetStoreResponse>

  /** Checks that no update comes besides the ones already taken. */
  expectQuiet: () => Promise<void>
  close: () => Promise<void>
}

const openClient = async (uri: string): Promise<TestClient> => {
  const ws = new WebSocket(uri)
  const replies = new Map<number, (reply: object) => void>()
  const updates: GetStoreResponse[] = []
  let lastId = 0

  ws.on('message', (data: Buffer) => {
    const message = JSON.parse(data.toString())
    if (message.id != null) return replies.get(message.id)?.(message)
    // Anything but an update goes in whole, so that the test trips over it:
    updates.push(message.method === 'subscribeRepo' ? message.params : message)
  })
  await new Promise((resolve, reject) => {
    ws.once('open', resolve)
    ws.once('error', reject)
  })

  return {
    async request(method, params) {
      const id = ++lastId
      const reply = await Promise.race([
        new Promise(resolve => {
          replies.set(id, resolve)
          ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
        }),
        delay(REPLY_TIMEOUT)
      ])
      expect(reply, `an answer to ${method}`).not.equals(undefined)
      return reply
    },
    async nextUpdate() {
      const end = Date.now() + UPDATE_TIMEOUT
      while (updates.length === 0 && Date.now() < end) await delay(10)
      const [update] = updates.splice(0, 1)
      expect(update, 'an update in time').not.equals(undefined)
      return update
    },
    async expectQuiet() {
      await delay(QUIET_TIME)
      expect(updates).deep.equals([])
    },
    async close() {
      const closed = new Promise(resolve => ws.once('close', resolve))
      ws.close()
      await closed
    }
  }
}

describe('Component: subscribeRepo over WebSocket', () => {
  const syncServer = makeTestSyncServer()
  const otherServer = makeTestSyncServer()
  let server: ListeningServer

  before(async () => {
    await Promise.all([syncServer.setup(), otherServer.setup()])
  })
  after(async () => {
    await Promise.all([syncServer.cleanup(), otherServer.cleanup()])
  })
  beforeEach(async () => {
    server = await syncServer.listen(makeWsServer)
  })
  afterEach(async () => {
    await server.close()
  })

  const connect = async (): Promise<TestClient> => await openClient(server.uri)

  /** Makes a repo with one file, and returns its hash. */
  const makeRepo = async (): Promise<{ syncKey: string; hash: string }> => {
    const syncKey = makeSyncKey()
    await syncServer.createRepo(syncKey)
    const { hash } = await syncServer.write(syncKey, { file1: text1 })
    return { syncKey, hash }
  }

  /** Subscribes an up-to-date client, and waits until changes reach it. */
  const subscribe = async (
    client: TestClient,
    repo: { syncKey: string; hash: string }
  ): Promise<void> => {
    const { syncKey, hash } = repo
    const reply = await client.request('subscribeRepo', { syncKey, hash })
    expect(reply.result).deep.equals({ success: true })
    expect(await client.nextUpdate()).deep.equals({ hash, changes: {} })
    await server.waitForChangeFeed()
  }

  it('sends the whole repo to a new client', async () => {
    const { syncKey, hash } = await makeRepo()
    const client = await connect()
    const reply = await client.request('subscribeRepo', { syncKey })
    expect(reply.result).deep.equals({ success: true })
    expect(await client.nextUpdate()).deep.equals({
      hash,
      changes: { file1: text1 }
    })
  })

  it('sends a returning client what it missed', async () => {
    const { syncKey, hash } = await makeRepo()
    const client = await connect()
    await subscribe(client, { syncKey, hash })
    await client.close()
    const written = await syncServer.write(syncKey, { file2: text2 }, hash)

    const returning = await connect()
    await returning.request('subscribeRepo', { syncKey, hash })
    expect(await returning.nextUpdate()).deep.equals({
      hash: written.hash,
      changes: { file2: text2 }
    })
  })

  knownFailure(
    missedChangesIssue,
    'sends a returning client later changes',
    async () => {
      const { syncKey, hash } = await makeRepo()
      const client = await connect()
      await subscribe(client, { syncKey, hash })
      await client.close()

      const returning = await connect()
      await subscribe(returning, { syncKey, hash })
      return async () => {
        for (const path of ['file2', 'file3']) {
          await syncServer.write(syncKey, { [path]: text2 })
          const { changes } = await returning.nextUpdate()
          expect(changes).deep.equals({ [path]: text2 })
        }
      }
    }
  )

  it('sends a change once, without the files the client has', async () => {
    const { syncKey, hash } = await makeRepo()
    const client = await connect()
    await subscribe(client, { syncKey, hash })

    const written = await syncServer.write(syncKey, { file2: text2 }, hash)
    expect(await client.nextUpdate()).deep.equals({
      hash: written.hash,
      changes: { file2: text2 }
    })
    await client.expectQuiet()
  })

  it('sends each change in turn', async () => {
    const { syncKey, hash } = await makeRepo()
    const client = await connect()
    await subscribe(client, { syncKey, hash })

    const second = await syncServer.write(syncKey, { file2: text2 }, hash)
    expect(await client.nextUpdate()).deep.equals({
      hash: second.hash,
      changes: { file2: text2 }
    })
    const third = await syncServer.write(syncKey, { file1: null }, second.hash)
    expect(await client.nextUpdate()).deep.equals({
      hash: third.hash,
      changes: { file1: null }
    })
    await client.expectQuiet()
  })

  knownFailure(
    missedChangesIssue,
    'sends a change made while it reads the one before',
    async () => {
      const { syncKey, hash } = await makeRepo()
      const client = await connect()
      await subscribe(client, { syncKey, hash })

      // The first change comes from the other server, so that the next read
      // here is the one for the client:
      await replicate(syncServer, otherServer)
      await otherServer.write(syncKey, { file2: text2 }, hash)
      const secondWrite = server.duringNextRead(async () => {
        await syncServer.write(syncKey, { file3: text3 })
        await delay(200)
      })
      await replicate(otherServer, syncServer)
      await secondWrite
      expect((await client.nextUpdate()).changes).deep.equals({ file2: text2 })
      return async () => {
        const { changes } = await client.nextUpdate()
        expect(changes).deep.equals({ file3: text3 })
      }
    }
  )

  it('sends a change that comes from another server', async () => {
    const { syncKey, hash } = await makeRepo()
    await replicate(syncServer, otherServer)
    const client = await connect()
    await subscribe(client, { syncKey, hash })

    const written = await otherServer.write(syncKey, { file2: text2 }, hash)
    await replicate(otherServer, syncServer)
    expect(await client.nextUpdate()).deep.equals({
      hash: written.hash,
      changes: { file2: text2 }
    })
    await client.expectQuiet()
  })

  it('sends nothing about other repos', async () => {
    const client = await connect()
    await subscribe(client, await makeRepo())

    const { syncKey } = await makeRepo()
    await syncServer.write(syncKey, { file2: text2 })
    await client.expectQuiet()
  })

  it('sends nothing after unsubscribing', async () => {
    const { syncKey, hash } = await makeRepo()
    const client = await connect()
    await subscribe(client, { syncKey, hash })

    const reply = await client.request('unsubscribeRepo', { syncKey })
    expect(reply.result).deep.equals({ success: true })
    await syncServer.write(syncKey, { file2: text2 })
    await client.expectQuiet()
  })

  knownFailure(
    noAnswerIssue,
    'answers an error for a repo that does not exist',
    async () => {
      const client = await connect()
      const syncKey = makeSyncKey()
      return async () => {
        const reply = await client.request('subscribeRepo', { syncKey })
        expect(reply.result).equals(undefined)
        expect(reply.error.code).equals(404)
        await client.expectQuiet()
      }
    }
  )

  knownFailure(
    missedChangesIssue,
    'sends a change to both clients of a repo',
    async () => {
      const { syncKey, hash } = await makeRepo()
      const client1 = await connect()
      const client2 = await connect()
      await subscribe(client1, { syncKey, hash })
      await subscribe(client2, { syncKey, hash })

      const written = await syncServer.write(syncKey, { file2: text2 }, hash)
      const update = { hash: written.hash, changes: { file2: text2 } }
      return async () => {
        expect(await client1.nextUpdate()).deep.equals(update)
        expect(await client2.nextUpdate()).deep.equals(update)
        await client1.expectQuiet()
        await client2.expectQuiet()
      }
    }
  )

  knownFailure(
    missedChangesIssue,
    'sends one client the changes of both its repos',
    async () => {
      const repo1 = await makeRepo()
      const repo2 = await makeRepo()
      const client = await connect()
      await subscribe(client, repo1)
      await subscribe(client, repo2)

      // Twice each, in case the repos only take turns:
      return async () => {
        for (const { syncKey } of [repo1, repo1, repo2, repo2]) {
          const path = `file${Math.random()}`
          await syncServer.write(syncKey, { [path]: text2 })
          const { changes } = await client.nextUpdate()
          expect(changes).deep.equals({ [path]: text2 })
        }
        await client.expectQuiet()
      }
    }
  )

  knownFailure(
    missedChangesIssue,
    'keeps a client subscribed when another one disconnects',
    async () => {
      const repo1 = await makeRepo()
      const repo2 = await makeRepo()
      const leaving = await connect()
      const staying = await connect()
      await subscribe(leaving, repo1)
      await subscribe(staying, repo2)

      await leaving.close()
      await syncServer.write(repo1.syncKey, { file2: text2 })
      return async () => {
        for (const path of ['file3', 'file4']) {
          await syncServer.write(repo2.syncKey, { [path]: text3 })
          const { changes } = await staying.nextUpdate()
          expect(changes).deep.equals({ [path]: text3 })
        }
      }
    }
  )

  knownFailure(
    missedChangesIssue,
    'keeps a client subscribed when another one unsubscribes',
    async () => {
      const repo1 = await makeRepo()
      const repo2 = await makeRepo()
      const leaving = await connect()
      const staying = await connect()
      await subscribe(leaving, repo1)
      await subscribe(staying, repo2)

      await leaving.request('unsubscribeRepo', { syncKey: repo1.syncKey })
      await syncServer.write(repo1.syncKey, { file2: text2 })
      return async () => {
        for (const path of ['file3', 'file4']) {
          await syncServer.write(repo2.syncKey, { [path]: text3 })
          const { changes } = await staying.nextUpdate()
          expect(changes).deep.equals({ [path]: text3 })
        }
      }
    }
  )
})
