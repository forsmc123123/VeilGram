import { createPrivateKey, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createSecureContext } from 'node:tls';
import { domainToASCII } from 'node:url';

export class TLSConfigurationError extends Error {}

function readTLSFile(env, name) {
  try {
    return readFileSync(env[name]);
  } catch (error) {
    if (error.code === 'ENOENT') throw new TLSConfigurationError(`${name}: file not found. Check the path and filename in .env.`);
    if (error.code === 'EACCES' || error.code === 'EPERM') {
      throw new TLSConfigurationError(`${name}: the process cannot read the file.`);
    }
    throw new TLSConfigurationError(`${name}: could not read the file.`);
  }
}

function secureContext(cert, key, name, host) {
  try {
    const certificate = new X509Certificate(cert);
    if (!certificate.checkPrivateKey(createPrivateKey(key))) {
      throw new TLSConfigurationError(`${name}: certificate and private key do not match.`);
    }
    if (host && !certificate.checkHost(host)) {
      throw new TLSConfigurationError('TLS_PATCH_CERT does not cover TLS_PATCH_HOST.');
    }
    return createSecureContext({ cert, key, minVersion: 'TLSv1.2' });
  } catch (error) {
    if (error instanceof TLSConfigurationError) throw error;
    throw new TLSConfigurationError(`${name}: invalid PEM certificate or private key.`);
  }
}

export function loadTLS(env = process.env, warn = console.warn) {
  const { TLS_CERT, TLS_KEY, TLS_PATCH_HOST, TLS_PATCH_CERT, TLS_PATCH_KEY } = env;
  const usePatchDomain = Boolean(TLS_PATCH_HOST || TLS_PATCH_CERT || TLS_PATCH_KEY);
  if (!(TLS_CERT && TLS_KEY)) {
    if (usePatchDomain || TLS_CERT || TLS_KEY) {
      throw new TLSConfigurationError('Default HTTPS requires both TLS_CERT and TLS_KEY.');
    }
    return undefined;
  }

  const options = { cert: readTLSFile(env, 'TLS_CERT'), key: readTLSFile(env, 'TLS_KEY') };
  secureContext(options.cert, options.key, 'Default HTTPS');
  if (!usePatchDomain) return options;

  try {
    if (!(TLS_PATCH_HOST && TLS_PATCH_CERT && TLS_PATCH_KEY)) {
      throw new TLSConfigurationError('Set all three variables: TLS_PATCH_HOST, TLS_PATCH_CERT, TLS_PATCH_KEY.');
    }
    const host = domainToASCII(TLS_PATCH_HOST.trim().replace(/\.$/, '')).toLowerCase();
    const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
    if (host.length > 253 || !dnsName.test(host)) {
      throw new TLSConfigurationError('TLS_PATCH_HOST must contain the domain only, without https:// or a port.');
    }
    const cert = readTLSFile(env, 'TLS_PATCH_CERT');
    const key = readTLSFile(env, 'TLS_PATCH_KEY');
    const patchContext = secureContext(cert, key, 'Patcher HTTPS', host);
    return {
      ...options,
      SNICallback(servername, callback) {
        callback(null, servername.toLowerCase().replace(/\.$/, '') === host ? patchContext : undefined);
      }
    };
  } catch (error) {
    const explanation = error instanceof TLSConfigurationError ? error.message : 'Could not load the certificate.';
    warn(`Patcher HTTPS disabled. Default HTTPS is still active. ${explanation}`);
    return options;
  }
}
