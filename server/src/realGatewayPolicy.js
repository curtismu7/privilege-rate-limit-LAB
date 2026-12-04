// Configuration and egress policy for the real measurement lane. Nothing in this module performs network I/O.
import dns from 'node:dns';
import net from 'node:net';
import { isLoopbackHost } from './safety.js';

export const LANE_PATH = '/llm/anthropic/v1/messages';
export const DEFAULT_MODEL = 'claude-sonnet-5-5'; // Same default as the sibling model-gateway labs; not a compatibility claim.
export const URL_NAME = 'PRL_LLM_GATEWAY_URL';
export const KEY_NAME = 'PRL_LLM_VIRTUAL_KEY';
export const MODEL_NAME = 'PRL_LLM_MODEL';
const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,99}$/;
const S = (rest) => `https://${rest}`;

const PRIVATE = new net.BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
]) PRIVATE.addSubnet(address, prefix, 'ipv4');
for (const [address, prefix] of [
  ['::', 96], ['::1', 128], ['64:ff9b::', 96], ['100::', 64], ['2001::', 32], ['2002::', 16],
  ['2001:db8::', 32], ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
]) PRIVATE.addSubnet(address, prefix, 'ipv6');

export function isPrivateAddress(raw) {
  const address = String(raw).replace(/^\[|\]$/g, '');
  const family = net.isIP(address);
  if (family === 0) return true;
  // Any IPv4-mapped address is local-only for this lab, regardless of dotted or hexadecimal spelling.
  if (family === 6 && address.startsWith('::ffff:')) return true;
  return PRIVATE.check(address, family === 4 ? 'ipv4' : 'ipv6');
}

// Reasons deliberately do not quote the supplied URL or key: either may contain a credential.
export function parseGatewayUrl(raw, { allowLoopbackHttp = false } = {}) {
  const text = String(raw ?? '').trim();
  const no = (reason) => ({ ok: false, reason: `${URL_NAME} ${reason}` });
  if (!text) return no('is empty.');
  if (text.length > 300 || /[\s\u0000-\u001f\u007f]/.test(text)) return no('is not a plain URL (a space, control character or more than 300 characters).');
  let url;
  try { url = new URL(text); } catch { return no('is not a URL.'); }
  const loopbackTest = allowLoopbackHttp === true && url.protocol === 'http:' && isLoopbackHost(url.hostname);
  if (url.protocol !== 'https:' && !loopbackTest) return no('must be an https URL.');
  if (url.username || url.password) return no('must not carry a user name or password.');
  if (url.search || url.hash) return no('must not carry a query or fragment.');
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host.endsWith('.')) return no('must not end its host name with a dot.');
  if (url.port === '0') return no('must not use port 0.');
  if (!loopbackTest) {
    const localName = host === 'localhost' || /\.(localhost|local|internal|lan|home|corp|intranet)$/.test(host) || !host.includes('.');
    if (net.isIP(host) ? isPrivateAddress(host) : localName) return no('must name a public host: loopback, private, link-local and local names are refused.');
  }
  const basePath = url.pathname.replace(/\/+$/, '');
  return { ok: true, host, origin: url.origin, base: `${url.origin}${basePath}`, loopbackTest };
}

// This exported view is safe for a caller to inspect: the virtual key never appears in it.
export function readRealSettings(env = {}, options = {}) {
  const { secret: _secret, ...safe } = readConfig(env, options);
  return safe;
}

function readConfig(env, { allowLoopbackHttp = false } = {}) {
  const rawUrl = String(env[URL_NAME] ?? '').trim();
  const key = String(env[KEY_NAME] ?? '').trim();
  const model = String(env[MODEL_NAME] ?? '').trim() || DEFAULT_MODEL;
  const how = 'Put the settings in this lab\'s own .env beside docker-compose.yml, then rebuild and restart it. Mock keeps working.';
  const off = (reason) => ({ available: false, reason, host: null, origin: null, base: null, model, secret: null });
  if (!rawUrl && !key) return off(`Real needs ${URL_NAME} (the gateway https origin) and ${KEY_NAME} (an llm-scoped agent key). ${how}`);
  if (!rawUrl) return off(`Real needs ${URL_NAME}: ${KEY_NAME} is set but the gateway URL is not. ${how}`);
  if (!key) return off(`Real needs ${KEY_NAME}: ${URL_NAME} is set but the key is not. ${how}`);
  if (!/^[\x21-\x7e]+$/.test(key)) return off(`${KEY_NAME} contains a space, line break or character that cannot go in a header, so the lab will not send it.`);
  if (!MODEL_PATTERN.test(model)) return off(`${MODEL_NAME} must be 1 to 100 characters using letters, digits, dot, underscore, colon, slash or dash.`);
  const url = parseGatewayUrl(rawUrl, { allowLoopbackHttp });
  if (!url.ok) return off(`${url.reason} Real stays off until it is fixed.`);
  return { ...url, available: true, reason: null, model, secret: key };
}

export { readConfig };

export function decideGatewayCall(input, { mode, origin = null, loopbackTest = false } = {}) {
  let url;
  try { url = new URL(String(input)); } catch { return { allow: false, code: 'PRL_BAD_URL', reason: 'Not a valid URL.' }; }
  if (mode !== 'real') return { allow: false, code: 'PRL_BLOCKED_MOCK', reason: 'The gateway call exists in Real only.' };
  if (!origin) return { allow: false, code: 'PRL_NOT_CONFIGURED', reason: 'Real is not configured.' };
  if (url.protocol !== 'https:' && !(loopbackTest && url.protocol === 'http:')) return { allow: false, code: 'PRL_BLOCKED_SCHEME', reason: 'Only https is allowed.' };
  if (url.username || url.password) return { allow: false, code: 'PRL_BLOCKED_CREDENTIALS', reason: 'A URL carrying credentials is refused.' };
  if (url.origin !== origin) return { allow: false, code: 'PRL_BLOCKED_ORIGIN', reason: 'Only the one configured gateway origin may be reached.' };
  return { allow: true };
}

// Node's resolver is checked again at connection time, including every address when {all:true} is requested.
export function makeLookup(lookup = (...args) => dns.lookup(...args)) {
  return (hostname, options, callback) => lookup(hostname, options, (error, address, family) => {
    if (error) return callback(error, address, family);
    const addresses = (Array.isArray(address) ? address.map((entry) => entry.address) : [address]);
    if (!addresses.length || addresses.some(isPrivateAddress)) {
      const refused = new Error('private address');
      refused.code = 'PRL_PRIVATE_ADDRESS';
      return callback(refused);
    }
    return callback(null, address, family);
  });
}

export function gatewaySelfTest() {
  const origin = 'https://gateway.example';
  const url = (raw, expected) => ({ name: `gateway URL ${raw}`, ok: parseGatewayUrl(raw).ok === expected });
  const call = (name, input, options, expected) => {
    const decision = decideGatewayCall(input, options);
    return { name, ok: (decision.allow ? 'allow' : decision.code) === expected };
  };
  const checks = [
    url(origin, true), url(`${origin}/base/`, true), url('http://gateway.example', false),
    url(S('127.0.0.1'), false), url(S('169.254.169.254'), false), url(S('[::1]'), false),
    url(S('user:password@gateway.example'), false), url(`${origin}/?key=value`, false),
    call('configured origin', `${origin}${LANE_PATH}`, { mode: 'real', origin }, 'allow'),
    call('Mock blocked', `${origin}${LANE_PATH}`, { mode: 'mock', origin }, 'PRL_BLOCKED_MOCK'),
    call('other origin', 'https://other.example/x', { mode: 'real', origin }, 'PRL_BLOCKED_ORIGIN'),
    call('other port', 'https://gateway.example:8443/x', { mode: 'real', origin }, 'PRL_BLOCKED_ORIGIN'),
  ];
  return { ok: checks.every((check) => check.ok), checks };
}
