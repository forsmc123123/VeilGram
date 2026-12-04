import { createHash, createPrivateKey, sign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { connect } from 'node:http2';

const subscription = '[a-f0-9]{64}';
const validSubscription = new RegExp(`^${subscription}$`);
const callback = new RegExp(`^/v1/push/notify/(${subscription})$`);
const deviceToken = /^(?:[a-f0-9]{2}){1,256}$/;
const alert = { title: 'VeilGram', body: 'Новое сообщение' };

export function sessionMessageNotification(update, peer, seen, since, now = Date.now()) {
  if (update._ !== 'updateNotificationGroup' || String(update.chat_id) === peer) return;
  let added = false;
  for (const item of update.added_notifications ?? []) {
    const message = item.type?.message;
    if (item.type?._ !== 'notificationTypeNewMessage' || message?.is_outgoing !== false ||
        !Number.isSafeInteger(message.id) || message.chat_id !== update.chat_id ||
        !Number.isSafeInteger(item.date) || item.date < Math.max(since, now / 1000 - 300)) continue;
    const key = `${message.chat_id}/${message.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size > 2048) seen.delete(seen.values().next().value);
    added = true;
  }
  if (added) return String(update.notification_sound_id) !== '0';
}

function createAPNs({ team, keyID, key, topic, environment }) {
  const origin = environment === 'development' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  let connection;
  let bearer;
  let issuedAt = 0;

  function authorization() {
    const now = Math.floor(Date.now() / 1_000);
    if (bearer && now - issuedAt < 45 * 60) return bearer;
    const input = `${encode({ alg: 'ES256', kid: keyID })}.${encode({ iss: team, iat: now })}`;
    const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
    issuedAt = now;
    bearer = `bearer ${input}.${signature.toString('base64url')}`;
    return bearer;
  }

  function session() {
    if (connection && !connection.closed && !connection.destroyed) return connection;
    const active = connect(origin);
    active.on('error', () => active.destroy());
    active.on('goaway', () => active.close());
    active.setTimeout(60_000, () => active.close());
    connection = active;
    return active;
  }

  return async (token, sound = true) => new Promise((resolve, reject) => {
    const stream = session().request({
      ':method': 'POST', ':path': `/3/device/${token}`,
      authorization: authorization(), 'apns-topic': topic, 'apns-push-type': 'alert',
      'apns-priority': '10', 'apns-expiration': String(Math.floor(Date.now() / 1_000) + 300),
      'apns-collapse-id': createHash('sha256').update(token).digest('hex'),
      'content-type': 'application/json'
    });
    let status;
    let body = '';
    stream.setEncoding('utf8');
    stream.on('response', (headers) => { status = headers[':status']; });
    stream.on('data', (chunk) => { if (body.length < 2048) body += chunk; });
    stream.on('error', reject);
    stream.on('close', () => { if (!stream.readableEnded) reject(new Error('APNs closed the stream')); });
    stream.setTimeout(7_000, () => stream.destroy(new Error('APNs request timed out')));
    stream.on('end', () => {
      let reason;
      try { reason = JSON.parse(body).reason; } catch { /* Successful APNs responses have no body. */ }
      resolve({ status, reason });
    });
    stream.end(JSON.stringify({ aps: { alert, sound: sound ? 'default' : undefined }, veilgram_relay: true }));
  });
}

export function configuredPushRelay(store, env = process.env, listenerActive) {
  const { VEILGRAM_PUSH_PUBLIC_URL: url, VEILGRAM_APNS_TEAM_ID: team, VEILGRAM_APNS_KEY_ID: keyID,
    VEILGRAM_APNS_KEY_PATH: keyPath, VEILGRAM_APNS_TOPIC: topic, VEILGRAM_APNS_ENVIRONMENT: environment } = env;
  if (!url && !team && !keyID && !keyPath && !topic && !environment) return;
  try {
    const publicURL = new URL(url);
    if (publicURL.protocol !== 'https:' || publicURL.username || publicURL.password || publicURL.pathname !== '/' ||
        publicURL.search || publicURL.hash || !/^[A-Z0-9]{10}$/.test(team) || !/^[A-Z0-9]{10}$/.test(keyID) ||
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i.test(topic) || !['development', 'production'].includes(environment)) {
      throw new Error('Invalid push configuration');
    }
    const key = createPrivateKey(readFileSync(keyPath));
    if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails.namedCurve !== 'prime256v1') {
      throw new Error('Invalid APNs key type');
    }
    return createPushRelay(store, { topic, origin: publicURL.origin, listenerActive, send: createAPNs({ team, keyID, key, topic, environment }) });
  } catch {
    console.warn('VeilGram push relay disabled. Check the APNs configuration and key path.');
  }
}

export function createPushRelay(store, { topic, origin, send, now = Date.now, listenerActive = () => false }) {
  async function deliver(entries, sound) {
    const { status, reason } = await send(entries[0].device_token, sound);
    if (status === 410 || reason === 'BadDeviceToken') {
      for (const entry of entries) store.expirePush(entry);
    } else if (status !== 200) {
      throw new Error('APNs delivery unavailable');
    }
  }

  async function handle(request, response, { reply, readBody, readBytes }) {
    const { method, url } = request;
    if (url === '/v1/push/devices' && ['PUT', 'DELETE'].includes(method)) {
      const bearer = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? '');
      const peer = bearer && store.authenticatedPeer(bearer[1]);
      if (!peer) return reply(response, 401, { error: 'authentication_required' });
      const { key, token, bundleID } = await readBody(request) ?? {};
      if (typeof key !== 'string' || !validSubscription.test(key)) return reply(response, 400, { error: 'invalid_subscription' });
      if (method === 'DELETE') {
        store.removePush(peer, key);
        return reply(response, 200, {});
      }
      if (typeof token !== 'string' || !deviceToken.test(token) || bundleID !== topic) {
        return reply(response, 400, { error: 'invalid_device_or_bundle_id' });
      }
      if (!store.registerPush(peer, key, token, now())) return reply(response, 409, { error: 'subscription_not_available' });
      return reply(response, 200, { endpoint: `${origin}/v1/push/notify/${key}` });
    }

    const match = method === 'PUT' && callback.exec(url);
    if (!match) return reply(response, 404, { error: 'not_found' });
    const content = await readBytes(request, 128);
    if (!content || !/^version=[0-9]{1,30}$/.test(content.toString('utf8').trim())) {
      return reply(response, 400, { error: 'invalid_push_signal' });
    }
    const key = match[1];
    const time = now();
    const entry = store.claimPush(key, time);
    if (!entry) return response.writeHead(204).end();
    if (listenerActive(entry.peer)) {
      store.retryPush(entry, time);
      return response.writeHead(204).end();
    }
    try {
      await deliver([entry], true);
      return response.writeHead(204).end();
    } catch {
      store.retryPush(entry, time);
      return reply(response, 503, { error: 'push_delivery_unavailable' });
    }
  }

  handle.notifyFromSession = async (peer, sound) => {
    if (!listenerActive(peer)) return;
    const byToken = Map.groupBy(store.pushDevices(peer, now()), entry => entry.device_token);
    const results = await Promise.allSettled(Array.from(byToken.values(), entries => deliver(entries, sound)));
    if (results.some(result => result.status === 'rejected')) {
      console.warn('APNs could not deliver a Telegram session notification to one or more devices.');
    }
  };
  return handle;
}
