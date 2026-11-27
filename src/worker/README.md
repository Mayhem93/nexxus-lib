# @mayhem93/nexxus-worker-lib

> The Nexxus workers as a library: the Writer, the Transport Manager and the websockets transport, plus the base classes they're built on.

---

## Overview

Each worker is its own process. It connects to the deployment's database, message queue and Redis, consumes one queue, and serves every application stored in the database.

The ready-to-run workers are [nexxus-worker-writer](https://github.com/Mayhem93/nexxus-worker-writer), [nexxus-worker-transport-manager](https://github.com/Mayhem93/nexxus-worker-transport-manager) and [nexxus-worker-websockets-transport](https://github.com/Mayhem93/nexxus-worker-websockets-transport) (Docker images `razvanbotea/nexxus-worker-*`), built on this package.

How a change travels:

1. The API publishes each write request to the `writer` queue as one message, its records in the request's order. A create of transient models skips the Writer and goes to `transport-manager` directly.
2. The **Writer** applies the records to the database and publishes the ones it wrote to `transport-manager`, in one message.
3. The **Transport Manager** finds every connection subscribed to each change, and publishes to each connection's transport queue a `device_message` with all of that connection's events.
4. The **transport** delivers them — the websockets transport over the connection's open socket.

Every write request travels with its `origin`: the `requestId` the API answered it with, and the device and connection that sent it. That connection is told how each item of the request ended, with `request_completed` and `request_failed` — see [Server → client](#server--client).

A device can hold several connections at once, one per socket: two browser tabs are two connections of one device. Each subscribes on its own. How many it can hold is its application's `connections.maxPerDevice`, 20 by default.

On logout, the API tears down every connection of the device, then publishes `device_logout` to each transport queue it had a connection on, and each transport closes those connections.

---

## Installation

```bash
npm install @mayhem93/nexxus-worker-lib @mayhem93/nexxus-core-lib @mayhem93/nexxus-database-lib @mayhem93/nexxus-message-queue-lib @mayhem93/nexxus-redis
```

The four packages after the workers are peer dependencies. Requires Node.js 24 or later.

---

## Running a worker

```js
import { NexxusConfigManager } from '@mayhem93/nexxus-core-lib';
import { NexxusRedis } from '@mayhem93/nexxus-redis';
import { NexxusBaseWorker, NexxusWriterWorker } from '@mayhem93/nexxus-worker-lib';

const configManager = new NexxusConfigManager('./nexxus-writer.conf.json');

await configManager.validateServices([ NexxusRedis, NexxusWriterWorker ]);

const config = configManager.getConfig('app');

// Built-in class names resolve directly; anything else is imported as an npm package.
const LoggerClass = await NexxusBaseWorker.resolveFactoryService(configManager, config.logger);
const DbClass     = await NexxusBaseWorker.resolveConstructableService(configManager, config.database);
const MqClass     = await NexxusBaseWorker.resolveConstructableService(configManager, config.message_queue);

// Validates the config sections the resolved classes declare.
await configManager.validateServices();

const logger = await LoggerClass.create({ configManager });
const worker = new NexxusWriterWorker({
  configManager,
  logger,
  database:     new DbClass({ configManager, logger }),
  messageQueue: new MqClass({ configManager, logger }),
  redis:        new NexxusRedis({ configManager, logger }),
});

await worker.init();

process.once('SIGTERM', () => worker.close());
process.once('SIGINT',  () => worker.close());
```

`NexxusTransportManagerWorker` and `NexxusWebsocketsTransportWorker` start the same way.

`init()`, in order:

1. Connects to the database, message queue and Redis, and waits until all three are up.
2. Loads every application, with its ACL roles.
3. A websockets transport picks its slot and creates its queue — see [Websockets transport](#websockets-transport).
4. Starts consuming its queue.
5. Starts the management server on `app.management.port`.
6. Registers with the Hub, when `app.hub` is set.
7. A transport then starts its listener: the websockets transport opens its WebSocket server on `app.port`, over TLS when `app.ssl` is set.

`init()` rejects, and the worker doesn't start, when an ACL role doesn't validate against its application's schema, a user type names a role that doesn't exist, or a websockets transport's slot or port is already taken.

While the database, the message queue or Redis is disconnected, the worker stops consuming. It resumes once all three are connected again.

A worker that can't go on emits `error` with a `FatalErrorException` and stops consuming for good; without an `error` listener, the process exits. A websockets transport does when it can't get its slot back after the message queue reconnects.

A message whose processing fails is retried or dead-lettered:

- **Invalid data, an application or model type the worker doesn't know, or an event it doesn't handle** — dead-lettered at once.
- **Any other failure** — retried after 1 s, 2 s and 4 s, then dead-lettered.
- **A failure while a service is down** — held until the service is back, then retried. It doesn't count as a retry.

The Writer fails a record that can't be written on its own, without failing the rest of its message — see [Writer](#writer). When the Writer or the Transport Manager dead-letters a write, the connection that sent it gets `request_failed` — see [Writer](#writer) and [Transport Manager](#transport-manager).

When the broker doesn't confirm a message a worker publishes on to the next stage:

- **Writer** — the message it was processing still succeeds, since its records are already written and retrying would write them again. The failure is logged as an error, and the events it carried are lost. Its dead-letter copy of the records it gave up on is the exception: the message is tried again, without writing anything again, and on its last try the failure is logged.
- **Transport Manager** — the message fails, so it's retried and dead-lettered like any other failure. It waits for every fan-out message to be confirmed first. A device may then receive the same events twice.

Messages dead-lettered from `writer` and `transport-manager` land in `writer.dlq` and `transport-manager.dlq`, created by the deployment bootstrap. The Writer also puts the records it gives up on in `writer.dlq` itself: the message it received, with only those records in `data`. Each dead-letter queue keeps the newest `message_queue.deadLetterMaxLength` messages (100 by default), for `message_queue.deadLetterRetention` seconds (3 days by default); a transport's are dropped. Each dead-lettered message is logged with its queue, event and error, and each record the Writer gives up on with its id and error. See [`nexxus-message-queue-lib`](../message_queue/README.md#failed-messages).

`close()` deregisters from the Hub, stops the management server, stops consuming and gives the messages being processed up to 10 seconds to finish, then disconnects from the database, message queue and Redis. A message still running after that goes back to its queue.

A websockets transport's `close()`, in order:

1. Stops accepting connections.
2. Stops consuming, giving the messages being processed up to 10 seconds to finish.
3. Closes every connection with code `1012`. Each one is torn down, its subscriptions removed. A connection still open after 3 seconds is cut off.
4. Deletes its slot queue.
5. Deregisters from the Hub, stops the management server, and disconnects from the database, message queue and Redis.

---

## Configuration

Every worker reads the `app` section of the config file. The `database`, `message_queue`, `redis` and `logger` sections belong to the adapters — see their packages for every key. How the file is found, and layered with environment variables, is described in [`nexxus-core-lib`](../core/README.md#configuration-management).

```jsonc
{
  "app": {
    "port": 7000,
    "logger": "WinstonNexxusLogger",
    "database": "NexxusElasticsearchDb",
    "message_queue": "NexxusRabbitMq",
    "management": { "port": 9004, "token": "<management token>" },
    "hub": { "endpoint": "http://hub.internal:9000", "token": "<hub token>" }
  },
  "database":      { "host": "localhost", "port": 9200 },
  "message_queue": { "host": "localhost", "port": 5672, "user": "nexxus", "password": "<password>" },
  "redis":         { "host": "localhost", "port": 6379 },
  "logger":        { "level": "info", "logType": "json", "transports": [ { "type": "stdout" } ] }
}
```

| Key | Required | Meaning |
| --- | --- | --- |
| `logger` | yes | Logger class: `WinstonNexxusLogger`, or an npm package name. |
| `database` | yes | Database adapter: `NexxusElasticsearchDb`, or an npm package name. |
| `message_queue` | yes | Message-queue adapter: `NexxusRabbitMq`, or an npm package name. |
| `management.port`, `management.token` | yes | Port and bearer token of the management server. |
| `hub.endpoint`, `hub.token` | no | Hub to register with. Without it the worker runs standalone. |
| `port` | websockets transport only | Port of the WebSocket server. |
| `ssl.sslKeyPath`, `ssl.sslCertPath` | no | Websockets transport: PEM key and certificate. When set, the transport accepts TLS connections only, at `wss://`. The certificate file holds the full chain: the server's certificate first, then the intermediate certificates. Without the intermediates, clients outside a browser, such as Node, refuse the connection. |
| `heartbeatInterval` | no | Websockets transport: seconds between pings to each connection, 5 to 300, default 30. Keep it below the idle timeout of a load balancer in front of the transport. |
| `maxMessageSize` | no | Websockets transport: largest message a client may send, in bytes after decompression, 16384 to 1048576, default 16384. |
| `registerTimeout` | no | Websockets transport: seconds a connection gets to register, 5 to 300, default 30. |

No worker reads environment variables of its own.

---

## Built-in workers

| Worker | Consumes | Hub role | Instances |
| --- | --- | --- | --- |
| `NexxusWriterWorker` | `writer` | `writer` | Any number, sharing the queue. |
| `NexxusTransportManagerWorker` | `transport-manager` | `transport-manager` | Any number, sharing the queue. |
| `NexxusWebsocketsTransportWorker` | `websockets-transport_<slot>` | `websockets-transport` | Any number, one queue each. |

### Writer

The Writer handles the records of a message together, with one database call per try. Each record succeeds or fails on its own.

- **Create** — validates each record against its model's schema, stores them, and publishes `model_created`. A record already stored means the same message is being processed again, usually after the message-queue connection dropped before the message was acknowledged. The Writer then publishes the record as stored, or nothing if it has been deleted since.
- **Update** — validates each record's patches, adds one that sets `updatedAt`, and applies them to the record in order, as one write. It publishes `model_updated` with each record's filterable fields as they are after the update. A record that doesn't exist fails with `not_found`.
- **Delete** — removes the records and publishes `model_deleted`. A record that doesn't exist, or no longer does, fails with `not_found`.
- A record that can't be written as sent, or that the database refuses for good, fails with `invalid`, and the error's message. A record that fails in a way worth retrying is tried again, alone, after 1 s, 2 s and 4 s; on its last try it fails with `error`.
- Once every record of a message is settled, the Writer publishes these, each when there's something to put in it:
  - the records written, to `transport-manager`, in one message, with `items` naming their places in the request when they aren't all of it;
  - the records that failed, to `transport-manager`, in one `request_failed`, unless the request came without a connection;
  - the records that failed for good, missing ones aside, to `writer.dlq`, in one message.
- A message dead-lettered whole fails its records not settled yet: with `invalid` and the error's message when the request can't be carried out, with `error` when its retries ran out. The records already written are passed on.
- On applications with access control, it also keeps the Redis copy of the fields ACL conditions are checked against.

### Transport Manager

It handles the changes of a message together. For each change, it collects:

- every connection with a subscription to a channel the change falls under, and
- every connection with a filtered subscription whose filter matches the changed record: the new record for a create, its filterable fields after an update, its filterable fields as they were before a delete.

Each Redis lookup is made once per message, however many changes it holds.

Each connection gets one `device_message` with all of its events from the message, in the request's order. Connections on one transport queue that get the same events through the same channels share one, which lists each of them as `{ deviceId, connectionId }`.

A stored filter that no longer compiles against the model's schema — after a field it names was removed, for example — is skipped with a warning; everyone else is still notified.

The connection that sent the request:

- The `device_message` that reaches it carries the request's `origin`, and the message's `items` when it has them. It's published once every other `device_message` of the message is confirmed. When none reaches the connection, its transport gets a `device_message` with no recipients and no events, carrying the `origin`. A connection that's gone, or closing, gets nothing.
- Each `request_failed` from the Writer is passed on to the transport holding that connection.
- When the Transport Manager dead-letters a message, it sends that transport a `request_failed` with `not_notified`, for the message's `items`, or for the whole request when it has none. A `request_failed` it dead-letters is dropped.

### Websockets transport

- Each instance consumes its own queue, `websockets-transport_<slot>`. The slot is the lowest number the Hub doesn't list as taken. Without a Hub the slot is 0, and a second instance fails to start.
- A registered connection is recorded in Redis on that queue, which is where the Transport Manager sends its events. It starts with no subscriptions, so a client subscribes again after every reconnect. On disconnect it is torn down, its subscriptions removed; the device's other connections keep theirs.
- A connection recorded on the instance's queue that the instance doesn't hold is dead: an instance that held the slot before crashed with it open. It is torn down the first time the instance meets it — when an event for it arrives, or when its device registers on this instance.
- A registration that takes a device over its application's `connections.maxPerDevice` evicts the device's oldest connections, wherever they are. Each one is torn down, then closed with code `4003`: by this instance when it holds it, otherwise by the instance that does, which gets a `connection_evicted` message on its queue. Push connections, dead ones and those being torn down don't count. Two registrations of a device at the same moment can leave it over the cap until its next registration.
- With `ssl` set, clients connect with `wss://`, and a plain `ws://` connection is refused. A page served over HTTPS can only open `wss://`.
- Messages of 2 KB or more are compressed for clients that support `permessage-deflate`. The server answers pings, and pings every connection every `heartbeatInterval` seconds; a connection that hasn't answered by the next ping is closed.
- A connection that hasn't registered `registerTimeout` seconds after it opened is closed with code `4004`. A message from a client larger than `maxMessageSize` bytes, after decompression, closes its connection with code `1009`.
- When its message-queue connection drops, the instance loses its slot queue with it. It closes every connection with code `1012`, and new ones with `1013`. Once the message queue is back, it declares the slot queue again and takes connections again. If the queue exists by then, another instance has taken the slot, and the worker emits `error`.

---

## Websockets protocol

Every frame is JSON: `{ "event": "<name>", "data": { … } }`.

### Client → server

| `event` | `data` | Reply |
| --- | --- | --- |
| `register` | `{ "token": "<access token>", "previousConnectionId": "<id>" }` | `register` with `{ "success": true, "connectionId": "<id>" }`, or `error` |
| `refresh_access_token` | `{ "token": "<new access token>" }` | `refresh_access_token` with `{ "success": true }`, or `error` |

A frame can be at most `maxMessageSize` bytes after decompression, 16 KiB unless the transport is configured otherwise. A larger one closes the connection with code `1009`.

- **`register`** binds the connection to the device the access token names; the token comes from the API. The reply's `connectionId` names this connection: it goes in the `nxx-connection-id` header of `POST` and `DELETE /subscription`. If it fails, the connection stays open and `register` can be sent again. A second `register` on a registered connection is ignored.
- **`previousConnectionId`** is optional: the `connectionId` of a connection that closed without the client asking, sent with the next `register`. That connection is torn down, with its subscriptions, before the new one opens. Only the device's own connections can be named, and naming one that is gone already does nothing. Naming one whose socket is still open can tear it down without closing the socket: it then gets no events, and the API answers `409` for it.
- **`refresh_access_token`** moves a registered connection onto a new access token from `POST /auth/refresh`, without reconnecting. Send it before the current token expires. The new token must name the same device and application.
- Any other `event` is ignored, without a reply.

### Server → client

| `event` | `data` |
| --- | --- |
| `model_created` | `{ "event", "model": { …the record }, "metadata": { "channels" } }` |
| `model_updated` | `{ "event", "model": { "id", "type", "appId", "userId", "version" }, "patches": [ { "op", "path", "value" } ], "metadata": { "channels" } }` |
| `model_deleted` | `{ "event", "model": { "id", "type", "appId", "userId" }, "metadata": { "channels" } }` |
| `request_completed` | `{ "event", "requestId", "items" }` |
| `request_failed` | `{ "event", "requestId", "reason", "message" }`, or `{ "event", "requestId", "items": [ { "index", "reason", "message" } ] }` |
| `error` | `{ "message", "code" }` |

- `metadata.channels` lists the channel ids, as returned by `POST /subscription`, that the event matched.
- `model.userId` is the id of the user who owns the record, which isn't necessarily whoever changed it.
- `patches` on `model_updated` are the record's patches as `PUT /model` took them — the `JsonPatch` schema in the API's `openapi.yaml` describes each `op` — plus one that sets `updatedAt`.
- `model.version` on `model_updated` is the record's version after the update. Apply the patches when it is one more than your copy's version; on a larger gap, read the record again.
- The same event can arrive more than once. A repeated `model_updated` carries the version your copy already has.
- An `error` frame doesn't say which frame it answers.

`request_completed` and `request_failed` go to the connection a create, update or delete named in `nxx-connection-id`, with the `requestId` its `202` returned. Each item of the request succeeds or fails on its own, and these frames name items by their place in the request's `items`, from 0:

| How the request ended | Frames |
| --- | --- |
| Every item went through | `request_completed` without `items` |
| Every item failed, all with the same `reason` and `message` | `request_failed` with `reason` and `message` |
| Every item failed, not all the same way | `request_failed` with `items` |
| Some items went through, some failed | `request_completed` with `items`, and `request_failed` with `items`, in either order |

- An item went through when it was written and its subscribers were told. When the connection is subscribed to the request's changes too, their events come first, in the request's order, each with the `requestId` in `metadata.requestId`.
- A `request_completed` or `request_failed` can arrive before the `202`, and more than once. Rarely, items that went through are named by a `request_failed` with `not_notified`, whether or not a `request_completed` came for them; they went through either way.
- No answer comes for a request without a token, one that names no connection, or one whose connection closed first. A request can also go unanswered when a worker stops mid-request.

| `reason` | Meaning |
| --- | --- |
| `not_found` | The record to update or delete doesn't exist: it never did, or it was deleted. |
| `invalid` | The item can't be carried out, however often it's sent. `message` says why. |
| `error` | It kept failing until the Writer gave up on it. |
| `not_notified` | The item went through, but its subscribers weren't told. |

| `code` | Meaning |
| --- | --- |
| `TOKEN_EXPIRED` | The token sent has expired. Get a new one from `POST /auth/refresh` and send it again. |
| `SESSION_ENDED` | The device's session is over, and refreshing won't help. Start a new session. |
| `INVALID_PARAMETERS` | Malformed frame, or a token that doesn't verify. |
| `DEVICE_NOT_FOUND` | The device the token names no longer exists. |
| `INTERNAL_SERVER_ERROR` | Unexpected server error. |

### Connection lifecycle

- Register within `registerTimeout` seconds of connecting, 30 unless the transport is configured otherwise, or the connection is closed with code `4004`.
- Subscribe over HTTP with `POST /subscription` once the connection is registered, with its `connectionId` in the `nxx-connection-id` header; the API answers `409` for a connection that isn't open.
- When the connection closes, its subscriptions are removed. After reconnecting, register and subscribe again: the new connection has a new `connectionId`. After a close the client didn't ask for, send the old `connectionId` as `previousConnectionId`.
- Nothing is delivered past the access token's expiry: the next event for the connection closes it with code `4002`. Each connection rests on its own access token.

| Close code | Reason | Client |
| --- | --- | --- |
| `4001` | `logged_out` | The session was ended with `POST /auth/logout`, which closes every connection of the device. Don't reconnect with it. |
| `4002` | `token_expired` | Refresh the token, reconnect, and register again. |
| `4003` | `evicted` | The device opened more connections than its application allows, and this was its oldest. Don't reconnect automatically: reconnecting evicts the device's next-oldest connection. |
| `4004` | `register_timeout` | The connection didn't register in time. Reconnect once you have a token to register with. |
| `1009` | | A frame was larger than the transport allows. Don't send it again. |
| `1012` | `service_restart` | The transport instance is shutting down, or has lost its message queue. Reconnect after a short random delay. |
| `1013` | `try_again_later` | The transport instance can't take connections right now. Reconnect later, waiting longer after each attempt. |

---

## Custom workers and transports

The built-in workers are subclasses of the exported base classes.

- **`NexxusBaseWorker`** — set `queueName` and `nodeRole`, a static `schemaPath` for the worker's `app` config, and implement `processMessage(msg)`. `publish(queue, payload)` sends to another queue; `getOwnStats()` adds fields to `/stats`. Nothing built in publishes to a custom queue. `onServiceDown(name)` runs when the database (`db`), message queue (`mq`) or Redis (`redis`) disconnects; `beforeResume()` runs before consuming resumes, once all three are back, and rejecting from it is fatal. `onDeadLetter(message, error, cause)` runs once a message from the worker's queue has been dead-lettered, with its last error; `cause` is `terminal` or `retries_exhausted`. A message's `retriesLeft` is how many more times it's tried if it fails, `0` on its last try.
- **`NexxusVolatileTransportWorker`** — for transports that hold open connections. Implement `initTransport()`, `sendToConnection(deviceId, connectionId, data)`, `disconnectDevice(deviceId, reason)` (every connection of the device on this instance), `disconnectConnection(deviceId, connectionId, reason)` (one connection, registered or still registering), `stopAcceptingConnections()`, `disconnectAllDevices(reason)` and `holdsConnection(connectionId)`. `disconnectAllDevices` resolves once every connection has been torn down. `holdsConnection` counts a registering connection as held from before `registerConnection` is called.
  - `authenticateDevice(token)` and `authenticateRefreshedToken(token, deviceId, appId)` check tokens; `authenticateDevice` returns the device's connections and its application's cap too.
  - `registerConnection(deviceId, connectionId)` and `unregisterConnection(deviceId, connectionId)` open and tear down a connection in Redis.
  - `releaseLostConnection(deviceId, connectionId)` tears down the connection a client says it lost.
  - `tearDownDeadConnections(deviceId, connections)` at register, and `tearDownDeadConnection(deviceId, connectionId)` for an event to a connection the instance doesn't hold, tear down dead connections in the background.
  - `evictConnectionsOverCap(registration, connectionId, lostConnectionId)`, once a connection has registered, evicts the device's oldest connections over the cap, in the background. A `connection_evicted` message is handled for you, through `disconnectConnection`.
  - Slot queues come with it.
- **`NexxusPersistentTransportWorker`** — for push services (APNs, FCM, …). All instances share one queue. Implement `initTransport()` and `sendToConnection(deviceId, connectionId, data)`; a push connection's id is its push token. `registerConnection(deviceId, connectionId)` and `unregisterConnection(deviceId, connectionId)` open and tear down one. No push transport ships yet.

`sendToConnection` is handed model events, and `request_completed` and `request_failed` for the connection that sent a write. The base class hands it every event of a `device_message` for each recipient, in order. For the connection that sent the request, it adds `metadata.requestId` to each event, then sends `request_completed`, with the message's `items` when it has them. A push transport has no connection to send the last two over: drop them.

`processMessage` or `sendToConnection` handed an event it doesn't handle rejects with `NexxusWorkerUnsupportedEventException`, so the message is dead-lettered at once.

---

## Management server and Hub

The management server answers `GET /stats` on `app.management.port`, with `Authorization: Bearer <app.management.token>`; a missing or wrong token gets `401`.

```json
{ "uptime": 812.4, "queueName": "websockets-transport_0", "loadedApps": 3, "initialized": true, "logger": { },
  "registeredClients": 120, "unregisteredClients": 2, "totalConnections": 122 }
```

The last three fields are the websockets transport's.

With `app.hub` set, a worker registers with the Hub under its role — a websockets transport with its slot too — retrying until the Hub answers, and deregisters on `close()`. An unreachable Hub doesn't stop the worker.

---

## Known limitations

- Applications and their ACL roles are read once, at startup. Restart every worker after creating or changing an application or a role; until then, the websockets transport refuses tokens of a new application.
- With the built-in Elasticsearch adapter, only the first 100 applications are loaded.

---

## Related packages

- [`@mayhem93/nexxus-api-lib`](../api/) — the API that publishes model writes and issues the tokens transports accept.
- [`@mayhem93/nexxus-core-lib`](../core/) — models, FilterQuery, JsonPatch, queue payload types, configuration, logging.
- [`@mayhem93/nexxus-database-lib`](../database/), [`@mayhem93/nexxus-message-queue-lib`](../message_queue/), [`@mayhem93/nexxus-redis`](../redis/) — the adapters workers are constructed with.

---

## Status

🚧 Pre-alpha. Queue payloads, the websockets protocol and config keys can still change between versions; breaking changes land without deprecation shims.

---

## License

MPL-2.0
