import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { profileServer } from './index.mjs';
import { createPushRelay } from './push-relay.mjs';
import { createStore } from './store.mjs';

test('authenticated devices receive Simple Push signals and can be removed', async (t) => {
  const store = createStore(':memory:');
  let time = Date.now();
  const own = store.registerPeer('123', time).token;
  const other = store.registerPeer('456', time).token;
  const key = 'a'.repeat(64);
  const topic = 'org.polus.messenger';
  const publicOrigin = 'https://patch.example.com';
  const delivered = [];
  const statuses = [200, 503, 410];
  const pushRelay = createPushRelay(store, { topic, origin: publicOrigin, now: () => time,
    send: async token => {
      delivered.push(token);
      return { status: statuses.shift() };
    }
  });
  const server = profileServer(store, undefined, { pushRelay }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    store.close();
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const token = 'ba'.repeat(32);
  const device = (method, bearer, bundleID = topic) => fetch(`${origin}/v1/push/devices`, {
    method, headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bearer}` },
    body: JSON.stringify({ key, token, bundleID })
  });
  const signal = (body = 'version=12', endpoint = key) => fetch(`${origin}/v1/push/notify/${endpoint}`, { method: 'PUT', body });

  assert.equal((await device('PUT', 'invalid')).status, 401);
  assert.equal((await device('PUT', own, 'other.example.app')).status, 400);
  const registration = await device('PUT', own);
  assert.equal(registration.status, 200);
  assert.equal((await registration.json()).endpoint, `${publicOrigin}/v1/push/notify/${key}`);
  assert.equal((await device('PUT', other)).status, 409);
  assert.equal((await device('DELETE', other)).status, 200);
  assert.equal((await signal('unexpected-data')).status, 400);
  assert.equal((await signal('version=12', 'b'.repeat(64))).status, 204);
  assert.equal(delivered.length, 0);
  assert.equal((await signal()).status, 204);
  assert.equal((await signal()).status, 204);
  assert.deepEqual(delivered, [token]);

  time += 2_000;
  assert.equal((await signal('version=1')).status, 503);
  assert.equal((await signal('version=1')).status, 204);
  time += 2_000;
  assert.equal((await signal()).status, 204);
  assert.deepEqual(delivered, [token, token, token]);

  assert.equal((await device('PUT', own)).status, 200);
  assert.equal((await device('DELETE', own)).status, 200);
  assert.equal((await signal()).status, 204);
  assert.equal(delivered.length, 3);
});
