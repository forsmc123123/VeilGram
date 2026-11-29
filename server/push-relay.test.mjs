import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { profileServer } from './index.mjs';
import { createPushRelay, sessionMessageNotification } from './push-relay.mjs';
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

test('personal session delivers only incoming Telegram notifications to the paired account', async t => {
  const store = createStore(':memory:');
  const now = Date.now();
  const date = Math.floor(now / 1000);
  const token = '12'.repeat(32);
  const key = 'a'.repeat(64);
  store.registerPush('123', key, token, now);
  store.registerPush('123', 'b'.repeat(64), token, now);
  store.registerPush('456', 'c'.repeat(64), 'de'.repeat(32), now);
  store.registerPush('123', 'd'.repeat(64), 'cc'.repeat(32), now - 8 * 24 * 3600_000);
  const deliveries = [];
  let connected = true;
  const pushRelay = createPushRelay(store, {
    topic: 'org.polus.messenger', origin: 'https://patch.example.com',
    listenerActive: peer => peer === '123' && connected,
    send: async (device, sound) => { deliveries.push([device, sound]); return { status: 200 }; }
  });
  const seen = new Set();
  const chat = 987;
  const item = { date, type: { _: 'notificationTypeNewMessage', message: { chat_id: chat, id: 1, is_outgoing: false } } };
  const update = { _: 'updateNotificationGroup', chat_id: chat, notification_sound_id: '0', added_notifications: [item] };
  const sound = sessionMessageNotification(update, '123', seen, date, now);
  assert.equal(sound, false);
  assert.equal(sessionMessageNotification(update, '123', seen, date, now), undefined);
  assert.equal(sessionMessageNotification(update, String(chat), new Set(), date, now), undefined);
  assert.equal(sessionMessageNotification(update, '123', new Set(), date + 1, now), undefined);
  const outgoing = { ...item, type: { ...item.type, message: { ...item.type.message, is_outgoing: true } } };
  assert.equal(sessionMessageNotification({ ...update, added_notifications: [outgoing] }, '123', new Set(), date, now), undefined);
  await pushRelay.notifyFromSession('123', sound);
  await pushRelay.notifyFromSession('456', true);
  assert.deepEqual(deliveries, [[token, false]]);

  const server = profileServer(store, undefined, { pushRelay }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); store.close(); });
  const signal = suffix => fetch(`http://127.0.0.1:${server.address().port}/v1/push/notify/${suffix}`, { method: 'PUT', body: 'version=1' });
  assert.equal((await signal(key)).status, 204);
  assert.equal(deliveries.length, 1);
  connected = false;
  await pushRelay.notifyFromSession('123', false);
  assert.equal((await signal(key)).status, 204);
  assert.deepEqual(deliveries, [[token, false], [token, true]]);
});
