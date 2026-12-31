import { randomBytes } from 'crypto'
import { setupDatabase } from 'edge-server-tools'
import { ChangeSet, GetStoreResponse } from 'edge-sync-client'
import http from 'http'
import nano from 'nano'
import { AddressInfo, Socket } from 'net'
import supertest from 'supertest'
import WebSocket from 'ws'

import { config } from '../../src/config'
import {
  getSettingsDatabaseSetup,
  getSettingsDb
} from '../../src/db/settings-db'
import {
  getStoreDatabaseSetup,
  getStoreDb,
  storeDatabaseName
} from '../../src/db/store-db'
import { AppState, makeServer } from '../../src/server'
import { syncKeyToRepoId } from '../../src/util/security'
import { delay, isSuccessfulResponse } from '../utils'
import { randomDatabaseName } from './app-test-kit'

/** A sync server with a store database of its own. */
export interface TestSyncServer {
  setup: () => Promise<void>
  cleanup: () => Promise<void>

  /** This server's store database, as CouchDB knows it. */
  databaseName: string

  createRepo: (syncKey: string) => Promise<void>
  read: (syncKey: string, hash?: string) => Promise<GetStoreResponse>
  write: (
    syncKey: string,
    changes: ChangeSet,
    hash?: string
  ) => Promise<GetStoreResponse>

  /** Lists the repo's documents that CouchDB has conflicting versions of. */
  listConflicts: (syncKey: string) => Promise<string[]>

  /** Lists the versions a file has had, latest first. */
  readVersions: (syncKey: string, path: string) => Promise<number[]>

  /** Serves the app, with the given WebSocket server, on a free port. */
  listen: (
    makeWss: (server: http.Server, appState: AppState) => WebSocket.Server
  ) => Promise<ListeningServer>
}

export interface ListeningServer {
  uri: string

  /** Resolves once CouchDB is sending the server its changes. */
  waitForChangeFeed: () => Promise<void>

  /**
   * Runs a task right after the server's next read of a repo's files,
   * before the server sees what it read. Resolves once the task is done.
   */
  duringNextRead: (task: () => Promise<void>) => Promise<void>
  close: () => Promise<void>
}

/** How long a task may wait for the server to read a repo's files. */
const READ_TIMEOUT = 5000

export const makeSyncKey = (): string => randomBytes(20).toString('hex')

/**
 * The server resolves conflicts in the database named `sync_store`, whatever
 * database it was given. So each server here reaches CouchDB through a proxy
 * that gives it a `sync_store` of its own, under a random name. This lets
 * several servers share one CouchDB, and leaves a real `sync_store` alone.
 */
export const makeTestSyncServer = (): TestSyncServer => {
  const storeSetup = randomDatabaseName(getStoreDatabaseSetup(config))
  const settingsSetup = randomDatabaseName(getSettingsDatabaseSetup())
  const couch = nano(config.couchUri)
  const proxy = makeCouchProxy(storeSetup.name)

  let agent: supertest.SuperTest<supertest.Test>
  const makeAppState = (): AppState => {
    const couchUri = proxy.uri()
    return {
      config: { ...config, couchUri },
      dbServer: nano(couchUri),
      settingsDb: getSettingsDb(couchUri, settingsSetup.name),
      storeDb: getStoreDb(couchUri)
    }
  }

  return {
    async setup() {
      await Promise.all(
        [storeSetup, settingsSetup].map(
          async setup =>
            await setupDatabase(config.couchUri, setup, { log: () => {} })
        )
      )
      await proxy.open()
      agent = supertest.agent(makeServer(makeAppState()))
    },

    async cleanup() {
      await proxy.close()
      await couch.db.destroy(storeSetup.name)
      await couch.db.destroy(settingsSetup.name)
    },

    databaseName: storeSetup.name,

    async createRepo(syncKey) {
      await agent.put(`/api/v2/store/${syncKey}`).expect(isSuccessfulResponse)
    },

    async read(syncKey, hash = '') {
      const response = await agent
        .get(`/api/v2/store/${syncKey}/${hash}`)
        .expect(isSuccessfulResponse)
      return response.body
    },

    async write(syncKey, changes, hash = '') {
      const response = await agent
        .post(`/api/v2/store/${syncKey}/${hash}`)
        .send({ changes })
        .expect(isSuccessfulResponse)
      return response.body
    },

    async listConflicts(syncKey) {
      const prefix = `${syncKeyToRepoId(syncKey)}:`
      const { rows } = await couch
        .use(storeSetup.name)
        .list({ conflicts: true, include_docs: true })
      return rows
        .filter(row => (row.doc as any)?._conflicts != null)
        .map(row => row.id)
        .filter(id => id.startsWith(prefix))
    },

    async readVersions(syncKey, path) {
      const id = `${syncKeyToRepoId(syncKey)}:${path}`
      const doc: any = await couch.use(storeSetup.name).get(id)
      return doc.versions
    },

    async listen(makeWss) {
      const appState = makeAppState()
      const server = http.createServer(makeServer(appState))
      const sockets = trackSockets(server)
      const changeFeed = proxy.nextChangeFeed()
      const wss = makeWss(server, appState)
      const port = await listenOnFreePort(server)

      return {
        uri: `ws://127.0.0.1:${port}`,
        async waitForChangeFeed() {
          await changeFeed
          // The request is on its way, so let CouchDB read it:
          await delay(200)
        },
        duringNextRead: proxy.duringNextRead,
        async close() {
          // Starting a running reader only returns its events. It reports
          // that its feed is cut off, and nothing in the server listens:
          const { changesReader } = appState.storeDb
          if ((changesReader as any).started === true) {
            changesReader.start({}).on('error', () => {})
            changesReader.stop()
            await changeFeed
          }
          proxy.reset()
          for (const client of wss.clients) client.terminate()
          await closeServer(server, sockets)
        }
      }
    }
  }
}

/**
 * Copies one server's store to another with CouchDB's own replicator, as in
 * production. It waits up to five seconds before it starts.
 */
export const replicateWithCouch = async (
  from: TestSyncServer,
  to: TestSyncServer
): Promise<void> => {
  await nano(config.couchUri).request({
    method: 'post',
    path: '_replicate',
    body: {
      source: `${config.couchUri}/${from.databaseName}`,
      target: `${config.couchUri}/${to.databaseName}`
    }
  })
}

/**
 * Does at once what the replicator does: copies every latest revision, those
 * in conflict included, along with its history.
 */
export const replicate = async (
  from: TestSyncServer,
  to: TestSyncServer
): Promise<void> => {
  const couch = nano(config.couchUri)
  const { results } = await couch
    .use(from.databaseName)
    .changes({ style: 'all_docs' })
  const revisions = results
    .filter(({ id }) => !id.startsWith('_design/'))
    .flatMap(({ id, changes }) => changes.map(({ rev }) => ({ id, rev })))

  const found = await couch.request({
    db: from.databaseName,
    method: 'post',
    path: '_bulk_get',
    qs: { revs: true },
    body: { docs: revisions }
  })
  const docs = found.results.flatMap((result: any) =>
    result.docs.map((doc: any) => doc.ok)
  )
  await couch.request({
    db: to.databaseName,
    method: 'post',
    path: '_bulk_docs',
    body: { docs, new_edits: false }
  })
}

interface CouchProxy {
  open: () => Promise<void>
  close: () => Promise<void>
  uri: () => string
  nextChangeFeed: () => Promise<void>
  duringNextRead: (task: () => Promise<void>) => Promise<void>

  /** Cuts off the change feeds, and forgets a task that has not run. */
  reset: () => void
}

const makeCouchProxy = (storeName: string): CouchProxy => {
  const couchUrl = new URL(config.couchUri)
  const storePath = new RegExp(`^/${storeDatabaseName}(?=[/?]|$)`)
  let port = 0
  let onChangeFeed = (): void => {}
  let readTask: (() => Promise<void>) | undefined
  let readTimeout: NodeJS.Timeout | undefined
  const changeFeeds = new Set<http.ServerResponse>()
  const clearReadTimeout = (): void => {
    if (readTimeout != null) clearTimeout(readTimeout)
  }

  const server = http.createServer((req, res) => {
    const url = req.url ?? '/'
    const upstream = http.request(
      {
        headers: { ...req.headers, host: couchUrl.host },
        hostname: couchUrl.hostname,
        method: req.method,
        path: url.replace(storePath, `/${storeName}`),
        port: couchUrl.port
      },
      reply => {
        const task = isFileRead(url) ? readTask : undefined
        if (task != null) readTask = undefined
        Promise.resolve(task?.())
          .then(() => {
            res.writeHead(reply.statusCode ?? 500, reply.headers)
            reply.pipe(res)
          })
          .catch(() => res.destroy())
      }
    )
    upstream.on('error', () => res.destroy())
    res.on('close', () => upstream.destroy())
    req.pipe(upstream)
    if (url.includes('/_changes')) {
      changeFeeds.add(res)
      res.on('close', () => changeFeeds.delete(res))
      onChangeFeed()
    }
  })
  const sockets = trackSockets(server)

  return {
    async open() {
      port = await listenOnFreePort(server)
    },
    async close() {
      await closeServer(server, sockets)
    },
    uri() {
      const out = new URL(config.couchUri)
      out.hostname = '127.0.0.1'
      out.port = port.toString()
      return out.href.replace(/\/$/, '')
    },
    async nextChangeFeed() {
      return await new Promise(resolve => {
        onChangeFeed = resolve
      })
    },
    async duringNextRead(task) {
      return await new Promise((resolve, reject) => {
        readTimeout = setTimeout(() => {
          reject(new Error('The server did not read any files'))
        }, READ_TIMEOUT)
        readTask = async () => {
          clearReadTimeout()
          await task().then(resolve, reject)
        }
      })
    },
    reset() {
      readTask = undefined
      clearReadTimeout()
      for (const res of changeFeeds) res.destroy()
    }
  }
}

/** Matches the view query that lists a repo's new files. */
const isFileRead = (url: string): boolean =>
  url.includes('/_view/version?') && url.includes('include_docs=true')

const trackSockets = (server: http.Server): Set<Socket> => {
  const sockets = new Set<Socket>()
  server.on('connection', (socket: Socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  return sockets
}

const listenOnFreePort = async (server: http.Server): Promise<number> => {
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', resolve)
  })
  return (server.address() as AddressInfo).port
}

const closeServer = async (
  server: http.Server,
  sockets: Set<Socket>
): Promise<void> => {
  const closed = new Promise<void>(resolve => {
    server.close(() => resolve())
  })
  for (const socket of sockets) socket.destroy()
  await closed
}
