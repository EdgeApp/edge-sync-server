import { expect } from 'chai'
import { GetStoreResponse } from 'edge-sync-client'
import { after, before, describe, it } from 'mocha'

import {
  makeSyncKey,
  makeTestSyncServer,
  replicate,
  replicateWithCouch
} from './util/sync-server-kit'
import { delay, makeEdgeBox } from './utils'

const oldText = makeEdgeBox('old text')
const textA = makeEdgeBox('text from server A')
const textB = makeEdgeBox('text from server B')

describe('Component: Replication between two sync servers', () => {
  const serverA = makeTestSyncServer()
  const serverB = makeTestSyncServer()

  before(async () => {
    await Promise.all([serverA.setup(), serverB.setup()])
  })
  after(async () => {
    await Promise.all([serverA.cleanup(), serverB.cleanup()])
  })

  /** Makes a repo that both servers have, holding one file. */
  const makeSharedRepo = async (): Promise<{
    syncKey: string
    hash: string
  }> => {
    const syncKey = makeSyncKey()
    await serverA.createRepo(syncKey)
    const { hash } = await serverA.write(syncKey, { note: oldText })
    await replicate(serverA, serverB)
    return { syncKey, hash }
  }

  /** Ends the servers' time apart. */
  const reconnect = async (): Promise<void> => {
    await replicate(serverA, serverB)
    await replicate(serverB, serverA)
  }

  /**
   * Reads the whole repo from both servers, which must agree, and must have
   * no conflict left once they have replicated their answers to it.
   */
  const readSettled = async (syncKey: string): Promise<GetStoreResponse> => {
    const fromA = await serverA.read(syncKey)
    const fromB = await serverB.read(syncKey)
    expect(fromA).deep.equals(fromB)

    await reconnect()
    expect(await serverA.listConflicts(syncKey)).deep.equals([])
    expect(await serverB.listConflicts(syncKey)).deep.equals([])
    expect(await serverA.read(syncKey)).deep.equals(fromA)
    expect(await serverB.read(syncKey)).deep.equals(fromA)
    return fromA
  }

  it('gives a client of one server what was written on the other', async () => {
    const { syncKey, hash } = await makeSharedRepo()
    expect(await serverB.read(syncKey)).deep.equals({
      hash,
      changes: { note: oldText }
    })

    // A client that moves to the other server only gets what is new:
    const written = await serverA.write(syncKey, { other: textA }, hash)
    await replicateWithCouch(serverA, serverB)
    expect(await serverB.read(syncKey, hash)).deep.equals({
      hash: written.hash,
      changes: { other: textA }
    })
  })

  it('keeps different files written on both servers while apart', async () => {
    const { syncKey, hash } = await makeSharedRepo()
    const fromA = await serverA.write(syncKey, { fileA: textA }, hash)
    const fromB = await serverB.write(syncKey, { fileB: textB }, hash)
    await reconnect()

    // Each client is missing the other one's file:
    const nextA = await serverA.read(syncKey, fromA.hash)
    const nextB = await serverB.read(syncKey, fromB.hash)
    expect(nextA.changes).to.deep.include({ fileB: textB })
    expect(nextB.changes).to.deep.include({ fileA: textA })

    const { changes } = await readSettled(syncKey)
    expect(changes).deep.equals({ note: oldText, fileA: textA, fileB: textB })
  })

  it('settles on the later of two changes to one file', async () => {
    const { syncKey, hash } = await makeSharedRepo()
    const fromA = await serverA.write(syncKey, { note: textA }, hash)
    await delay(10)
    const fromB = await serverB.write(syncKey, { note: textB }, hash)
    await reconnect()

    // The client whose change lost must hear about it:
    const nextA = await serverA.read(syncKey, fromA.hash)
    expect(nextA.changes).deep.equals({ note: textB })
    const nextB = await serverB.read(syncKey, fromB.hash)
    expect(nextB.changes).to.deep.include({ note: textB })

    const { changes } = await readSettled(syncKey)
    expect(changes).deep.equals({ note: textB })
  })

  it('settles on the file that changed more often while apart', async () => {
    const { syncKey, hash } = await makeSharedRepo()
    const first = await serverA.write(syncKey, { note: textB }, hash)
    await serverA.write(syncKey, { note: textA }, first.hash)
    await delay(10)
    const fromB = await serverB.write(syncKey, { note: textB }, hash)
    await reconnect()

    const nextB = await serverB.read(syncKey, fromB.hash)
    expect(nextB.changes).deep.equals({ note: textA })

    const { changes } = await readSettled(syncKey)
    expect(changes).deep.equals({ note: textA })
  })

  it('keeps the versions of both changes', async () => {
    const { syncKey, hash } = await makeSharedRepo()
    await serverA.write(syncKey, { other: textA }, hash)
    await serverA.write(syncKey, { note: textA })
    const fromB = await serverB.write(syncKey, { note: textB }, hash)
    await reconnect()

    // Reading makes server B merge the two:
    const nextB = await serverB.read(syncKey, fromB.hash)
    expect(nextB.changes).to.deep.include({ note: textA })
    expect(await serverA.read(syncKey)).deep.equals(await serverB.read(syncKey))
    expect(await serverA.readVersions(syncKey, 'note')).deep.equals([3, 2, 1])
    expect(await serverB.readVersions(syncKey, 'note')).deep.equals([3, 2, 1])
  })

  it('corrects a client that was ahead when its change lost', async () => {
    const { syncKey, hash } = await makeSharedRepo()
    const first = await serverA.write(syncKey, { note: textB }, hash)
    await serverA.write(syncKey, { note: textA }, first.hash)
    const second = await serverB.write(syncKey, { note: textB }, hash)
    const fromB = await serverB.write(syncKey, { other: textB }, second.hash)
    await reconnect()

    // The client's version is no lower than the winner's, so only the sum in
    // its hash shows that it is missing something:
    const nextB = await serverB.read(syncKey, fromB.hash)
    expect(nextB.changes).to.deep.include({ note: textA })

    const { changes } = await readSettled(syncKey)
    expect(changes).deep.equals({ note: textA, other: textB })
  })

  it('settles on a deletion made after a change', async () => {
    const { syncKey, hash } = await makeSharedRepo()
    const fromA = await serverA.write(syncKey, { note: textA }, hash)
    await delay(10)
    await serverB.write(syncKey, { note: null }, hash)
    await reconnect()

    const nextA = await serverA.read(syncKey, fromA.hash)
    expect(nextA.changes).deep.equals({ note: null })

    const { changes } = await readSettled(syncKey)
    expect(changes).deep.equals({ note: null })
  })

  it('joins a repo that was created on both servers', async () => {
    const syncKey = makeSyncKey()
    await serverA.createRepo(syncKey)
    await delay(10)
    await serverB.createRepo(syncKey)
    await serverA.write(syncKey, { fileA: textA })
    await serverB.write(syncKey, { fileB: textB })
    await reconnect()

    const { changes } = await readSettled(syncKey)
    expect(changes).deep.equals({ fileA: textA, fileB: textB })
  })

  it('accepts a write to a file in conflict', async () => {
    const { syncKey, hash } = await makeSharedRepo()
    await serverA.write(syncKey, { note: textA }, hash)
    const fromB = await serverB.write(syncKey, { note: textB }, hash)
    await reconnect()

    const newText = makeEdgeBox('text after the conflict')
    expect((await serverB.listConflicts(syncKey)).length).equals(1)
    await serverB.write(syncKey, { note: newText }, fromB.hash)
    expect(await serverB.listConflicts(syncKey)).deep.equals([])
    await replicate(serverB, serverA)

    const { changes } = await readSettled(syncKey)
    expect(changes).deep.equals({ note: newText })
  })
})
