import { timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import fastifyStatic from '@fastify/static';
import fastifyWebsocket from '@fastify/websocket';
import {
  findAppRoot,
  isDemoMode,
  isInsideAllowlist,
  loadConfig,
  SETUP_API_KEY_ENV,
  SETUP_MODEL_ID,
} from './config.js';
import { parkQueuedTasksForShutdown, pruneBackups, Store } from './store.js';
import { killAllCliChildren, resolveDraftPlan, runBrainPrompt } from './adapters.js';
import { publicState, queryTasks, TERMINAL_STATUSES } from './publicState.js';
import { buildTaskHistoryExport, taskHistoryToCsv } from './taskExport.js';
import {
  cancelTask,
  passTask,
  createTask,
  decideApproval,
  newId,
  redispatchTask,
  resolveNeedsVerification,
  retryApproval,
} from './dispatch.js';
import { startScheduler } from './scheduler.js';
import { DEVICE_SESSION_MAX_AGE_SECONDS, Pairing } from './pairing.js';
import { QuarterdHost } from './quarterdHost.js';
import { PAIRING_CODE_ERRORS, parsePairingCode } from '../quarterd/deployment.js';
import {
  OFFICE_ADDRESS_ERRORS,
  officeAddressGuard,
  parseOfficeAddress,
  probeOfficeAddress,
  writeOfficeAddressToConfigFile,
} from './officeAddress.js';
import { isActiveTask } from '../shared/types.js';
import { decodedPathname, isApiPath, validateOriginHost } from './security.js';
import { internalModelConfigError, modelNameError, moveEmployeeToBrain } from './routing.js';
import { MAX_DEPARTMENTS, MAX_EMPLOYEES, MAX_MODELS, MAX_ROUTINES, sanitizeImport } from './import.js';
import {
  APPROVAL_ACTION_SPEC,
  CONNECT_SPEC,
  DEFAULT_BRAIN_SPEC,
  DEPARTMENT_SPEC,
  EMPTY_ACTION_SPEC,
  EMPLOYEE_SPEC,
  MODEL_SPEC,
  PASS_TASK_SPEC,
  REFRESH_MODELS_SPEC,
  ROUTINE_SPEC,
  SERVICE_ID_SPEC,
  SETUP_SPEC,
  TASK_SPEC,
  TEMPLATE_SPEC,
  TOGGLE_SPEC,
  parseBody,
} from './validate.js';
import {
  deleteDepartmentCascade,
  moveEmployeeToDepartment,
  pinConfidentialBeforeRelax,
  pinRoutinesConfidential,
  validateReportingLines,
} from './org.js';
import {
  applyTemplate,
  buildConfigExport,
  deleteSetupKey,
  saveSetup,
  setupStatus,
  testSetupConnection,
  type SetupInput,
} from './setup.js';
import type { Department, Employee, ModelConfig, OfficeState, Routine } from '../shared/types.js';
import { cronHasNextRun, isValidCron, nextRunAt } from '../shared/schedule.js';
import { MAX_SAVED_PRESETS, themeFromState, validateSavedPresets, validateTheme } from '../shared/theme.js';
import {
  connectService,
  disconnectService,
  isServiceJoined,
  knownModelsForBrain,
  missingSpecificModels,
  migrateAssumedInternalMarks,
  migrateLegacySetup,
  refreshServiceModels,
  restoreConnectedServiceBrains,
  serviceStatuses,
  setDefaultBrain,
  testService,
  writeServicesToConfigFile,
  type ConnectInput,
} from './services.js';
import { SERVICES, serviceIdFromSentinel, serviceKeySentinel } from '../shared/services.js';
import {
  applyPlan,
  architectSystemPrompt,
  companyFingerprint,
  dropPlan,
  getPlan,
  parseArchitectReply,
  readUndo,
  simulatePlan,
  storePlan,
  undoLastPlan,
  MAX_CHAT_MESSAGE_CHARS,
} from './architect.js';

/** Employee workspace must sit inside the allowlist — checked when saved,
 *  not first discovered as a failed task at dispatch time. */
function workspaceError(workspace: string | undefined): string | null {
  if (!workspace?.trim()) return null;
  if (isInsideAllowlist(workspace.trim(), config.workspaces)) return null;
  return 'That workspace folder is not in the allowed list. Add its parent folder to "workspaces" in config.local.json, or leave the workspace empty to use the built-in one.';
}

/** A catalog model's endpoint/env-key pair: the env value is sent as a
 *  Bearer key to the endpoint, so AQ_* (our own token/config) and
 *  non-URL endpoints are refused at save time. */
function modelEndpointError(model: ModelConfig, allowedAqSentinel?: string | null): string | null {
  if (model.endpoint?.trim()) {
    let url: URL;
    try {
      url = new URL(model.endpoint.trim());
    } catch {
      return 'That endpoint does not look like a web address (it should start with http:// or https://).';
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      return 'The endpoint must start with http:// or https://.';
    }
    if (url.username || url.password || url.search || url.hash) {
      return 'Please remove the username/password, query, and fragment from the endpoint address.';
    }
    model.endpoint = url.href.replace(/\/+$/, '');
  }
  if (model.apiKeyEnv) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(model.apiKeyEnv)) {
      return 'The key environment variable name may only contain letters, digits, and underscores.';
    }
    // A connected service brain legitimately carries its own AQ_SVC_*
    // sentinel (resolved from config.local.json, never from the
    // environment), so renaming/editing it must not be refused for
    // keeping that sentinel. Any other AQ_* name is still refused.
    if (/^AQ_/i.test(model.apiKeyEnv) && model.apiKeyEnv !== allowedAqSentinel) {
      return "Agent Quarter's own AQ_* variables cannot be used as a model API key.";
    }
  }
  return null;
}

const config = loadConfig();
const store = new Store(config.dataDir);
// Paired phones/tablets hold their own revocable sessions; the master
// key itself never leaves this computer (see server/pairing.ts).
const pairing = new Pairing(config.dataDir);
// quarterd deployment (who may use this computer's AI agents):
// local-only by default — start() dials nothing unless the owner
// previously registered a named remote server. Audit entries land
// in the company audit log like every other consequential change.
const quarterdHost = new QuarterdHost(config, (action, detail) => {
  store.audit(action, detail);
  store.save();
});
// Legacy single-setup installs become normal services at startup (#45), so
// every card button works on the record it shows. A migration failure is
// logged, not fatal: the legacy-aware status/test paths still work.
try {
  migrateLegacySetup(store, config);
} catch (err) {
  console.error(`Legacy setup migration failed: ${String(err instanceof Error ? err.message : err)}`);
}
// Services joined before internal became an explicit choice must not keep
// an assumed internal mark (#55). Failure is logged; the in-memory marks
// are already cleared, so confidential routing stays safe this run.
try {
  migrateAssumedInternalMarks(store, config);
} catch (err) {
  console.error(`Assumed-internal migration failed: ${String(err instanceof Error ? err.message : err)}`);
}
// 8MB: a full-company backup with many employees must fit, but imports
// are untrusted input and never need unbounded bodies.
/**
 * Who is calling: the master key (the computer itself) or one paired
 * device. A paired phone is the owner's, so it may view state, dispatch
 * and approve work, run routines, and edit the org — but it is NOT the
 * master. Credential/key/company-replace surfaces stay master-only:
 * starting pairing (a stolen phone must not mint more sessions),
 * revoking OTHER devices (self-revoke is fine), first-run setup,
 * company export/import, and connecting/disconnecting/testing AI
 * services (those handle API keys). The auth hook tags every request
 * with its credential; live sockets remember theirs so revoking a
 * device also ends its already-open WebSocket(s).
 */
type AqCredential = { kind: 'master' } | { kind: 'device'; deviceId: string };
declare module 'fastify' {
  interface FastifyRequest {
    aqCredential?: AqCredential;
  }
}
interface LiveSocket {
  send: (data: string) => void;
  readyState: number;
  bufferedAmount: number;
  ping: () => void;
  terminate: () => void;
  close: (code?: number) => void;
  on: (event: string, listener: () => void) => void;
}
const sockets = new Set<LiveSocket>();
/**
 * The state the browser sees: publicState plus round-22 model
 * warnings (chosen specific models that vanished from the account's
 * last known list), derived fresh on every push so the org chart,
 * employee table/card and task form warn without opening AI services.
 */
let lastModelWarningSig = '';
function pushedState(): OfficeState {
  const warnings = missingSpecificModels(config, store.state);
  lastModelWarningSig = JSON.stringify(warnings);
  return {
    // Totals only: a broadcast must not parse (or keep resident) the
    // whole task archive just to report honest counts (round 24).
    ...publicState(store.state, store.archivedSummary()),
    ...(warnings.length > 0 ? { modelWarnings: warnings } : {}),
  };
}
/**
 * A catalog refresh can create/clear warnings without any state
 * mutation, so no save/broadcast would otherwise carry them to the
 * other surfaces. Push only when the warning set actually changed.
 */
function broadcastIfModelWarningsChanged(): void {
  const warnings = missingSpecificModels(config, store.state);
  const sig = JSON.stringify(warnings);
  if (sig === lastModelWarningSig) return;
  lastModelWarningSig = sig;
  const payload = JSON.stringify({ type: 'state', state: pushedState() });
  for (const socket of sockets) {
    if (socket.readyState !== 1) continue;
    try {
      socket.send(payload);
    } catch {
      /* client gone */
    }
  }
}
const socketCredential = new WeakMap<LiveSocket, AqCredential>();
function terminateDeviceSockets(deviceId: string): void {
  for (const socket of sockets) {
    const credential = socketCredential.get(socket);
    if (credential?.kind === 'device' && credential.deviceId === deviceId) {
      sockets.delete(socket);
      try {
        socket.terminate();
      } catch {
        /* already gone */
      }
    }
  }
}
/**
 * End every paired device's live socket. Used when the office web
 * address is removed/changed: sessions that came in through that
 * address stop immediately (the Host guard refuses the address from
 * then on, so they cannot reconnect through it either).
 */
function terminateAllDeviceSockets(): void {
  for (const socket of sockets) {
    if (socketCredential.get(socket)?.kind === 'device') {
      sockets.delete(socket);
      try {
        socket.terminate();
      } catch {
        /* already gone */
      }
    }
  }
}

/** Routes a paired device must never reach (see AqCredential above). */
function isMasterOnlyRoute(method: string, pathname: string, deviceId: string): boolean {
  if (method === 'POST' && pathname === '/api/pairing/start') return true;
  // Changing which web address may reach the office is a sign-in
  // change: master key on this computer only, never a paired phone.
  if (pathname === '/api/office-address' && method !== 'GET') return true;
  // Who may use this computer's AI agents is the owner's call on this
  // computer: registering/disconnecting a remote server is master-only.
  if (pathname.startsWith('/api/quarterd') && method !== 'GET') return true;
  if (method === 'POST' && pathname === '/api/office-address/test') return true;
  const revoke = /^\/api\/pairing\/devices\/([^/]+)$/.exec(pathname);
  if (method === 'DELETE' && revoke) {
    let target = revoke[1];
    try {
      target = decodeURIComponent(target);
    } catch {
      /* keep raw; it will not match the device id */
    }
    return target !== deviceId;
  }
  if (pathname === '/api/setup' || pathname.startsWith('/api/setup/')) return true;
  if (pathname === '/api/config/export' || pathname === '/api/config/import') return true;
  if (
    method === 'POST' &&
    (pathname === '/api/services/connect' ||
      pathname === '/api/services/disconnect' ||
      pathname === '/api/services/test')
  )
    return true;
  // Brains carry endpoint + apiKeyEnv: a paired device that could add
  // or repoint one could route a stored API key to a server it chose.
  // Creating/editing/deleting brains is master-only, like connecting a
  // service; assigning an existing brain to an employee stays everyday.
  if (pathname === '/api/models' || pathname.startsWith('/api/models/')) return true;
  return false;
}
const DEVICE_SCOPE_ERROR =
  'This needs the master key on the computer where Agent Quarter runs. ' +
  'A paired phone cannot change sign-in, keys, or replace the company.';

function cookieValue(cookieHeader: string | undefined, name: string): string {
  const raw = new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(cookieHeader ?? '')?.[1];
  if (!raw) return '';
  try {
    return decodeURIComponent(raw);
  } catch {
    return '';
  }
}
function masterTokenMatches(presented: string): boolean {
  if (!config.token || !presented) return false;
  const expected = Buffer.from(config.token);
  const given = Buffer.from(presented);
  return given.length === expected.length && timingSafeEqual(given, expected);
}
/**
 * Resolve the credential a request presents, or null. ANY correct
 * credential wins (#79): a stale cookie must not veto a correct
 * header/query token. The query form is WebSocket-only (browsers
 * cannot set headers there), keeping tokens out of API URLs. With no
 * key configured (AQ_NO_TOKEN opt-in) and no device session, the
 * caller is the local owner: master.
 */
function presentedCredential(
  headers: { authorization?: string; cookie?: string },
  queryToken?: string,
): AqCredential | null {
  const header = headers.authorization ?? '';
  const candidates = [
    header.startsWith('Bearer ') ? header.slice(7) : '',
    cookieValue(headers.cookie, 'aq_session'),
    ...(queryToken !== undefined ? [queryToken] : []),
  ];
  if (candidates.some((presented) => masterTokenMatches(presented))) return { kind: 'master' };
  const deviceSecret = cookieValue(headers.cookie, 'aq_device');
  const device = deviceSecret ? pairing.deviceForSecret(deviceSecret) : null;
  if (device) return { kind: 'device', deviceId: device.id };
  if (!config.token) return { kind: 'master' };
  return null;
}

const app = Fastify({ logger: false, bodyLimit: 8 * 1024 * 1024 });

// Cross-site / DNS-rebinding guard for every API route, including the
// WebSocket upgrade: a malicious webpage must not read state or approve
// tasks through the user's browser. Runs before the token check and also
// when no AQ_TOKEN is configured.
app.addHook('onRequest', async (req, reply) => {
  // The office must never be framed by another site: an iframed copy could
  // trick the user into clicking Approve (clickjacking). nosniff/referrer
  // keep state and tokens from leaking through content-type confusion or
  // outbound links.
  reply
    .header('x-frame-options', 'DENY')
    .header('content-security-policy', "frame-ancestors 'none'; base-uri 'self'; object-src 'none'")
    .header('x-content-type-options', 'nosniff')
    .header('referrer-policy', 'no-referrer');
  // Judge the decoded path: the router decodes /%61pi/state to the API,
  // so a raw-string prefix check would let encoded requests skip every
  // check below (Host, Origin, and token alike).
  if (decodedPathname(req.url) === null) {
    await reply.code(400).send({ error: 'Malformed URL encoding' });
    return;
  }
  const api = isApiPath(req.url);
  // Host/Origin guard covers the static UI too, not just /api/: a
  // DNS-rebound hostname must not even load the office page.
  const addressGuard = officeAddressGuard(config.officeAddress ?? null);
  const verdict = validateOriginHost(
    { host: req.headers.host, origin: req.headers.origin },
    {
      port: config.port,
      allowedHosts: config.allowedHosts,
      exactAllowedHosts: addressGuard.exactAllowedHosts,
      allowedOrigins: [...config.allowedOrigins, ...addressGuard.allowedOrigins],
      devMode: config.devMode,
    },
  );
  if (!verdict.ok) {
    await reply.code(403).send({ error: verdict.reason });
    return;
  }
  // Access token (always set unless AQ_NO_TOKEN=1): without it, any
  // local process — including a prompt-injected agent employee running
  // curl — could approve its own outward draft. The start scripts open
  // the browser with ?token= once; that visit sets an HttpOnly
  // SameSite=Strict session cookie so plain bookmarks keep working,
  // while non-browser callers still need the token itself. The query
  // form is otherwise accepted only for the WebSocket upgrade
  // (browsers cannot set headers there); API routes take the
  // Authorization header or the cookie, keeping tokens out of URLs.
  // Shutdown gate (#78): once stopping, no new work may be created,
  // approved, or dispatched while running programs are being stopped.
  // Reads still answer so the page can show the final state. This runs
  // before the token check so it also holds with AQ_NO_TOKEN=1.
  if (
    api &&
    config.stopping &&
    decodedPathname(req.url) !== '/api/health' &&
    req.method !== 'GET' &&
    req.method !== 'HEAD'
  ) {
    await reply
      .code(503)
      .send({ error: 'Agent Quarter is stopping, so nothing new was started. Start it again to continue.' });
    return;
  }
  const secureCookie =
    req.headers['x-forwarded-proto'] === 'https' || req.protocol === 'https' ? '; Secure' : '';
  if (!api) {
    const queryToken = (req.query as Record<string, string> | undefined)?.token;
    if (config.token && queryToken && masterTokenMatches(queryToken)) {
      reply.header(
        'set-cookie',
        `aq_session=${encodeURIComponent(config.token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secureCookie}`,
      );
    }
    return;
  }
  // Health is token-exempt (Host/Origin guard above still applies): the
  // start scripts poll it before opening the browser and cannot know the
  // token, and it reveals nothing but the app name.
  if (decodedPathname(req.url) === '/api/health') return;
  // Welcome is key-exempt so an unauthenticated visitor can be told the
  // truth in plain words: not set up yet (do first setup on the computer
  // itself) vs set up (pair this device / use your key). It reveals only
  // two booleans (configured, and whether this request is signed in) —
  // no company name, services, or state.
  if (decodedPathname(req.url) === '/api/welcome' && req.method === 'GET') return;
  // Pairing claim is key-exempt by design: the single-use six-digit
  // code IS the credential, and the phone claiming it has no key yet.
  // Host/Origin guard above still applies, attempts are rate-limited
  // in server/pairing.ts, and success yields only that device's own
  // revocable session — never the master key.
  if (decodedPathname(req.url) === '/api/pairing/claim' && req.method === 'POST') return;
  const query = (req.query as Record<string, string> | undefined)?.token;
  const isWs = decodedPathname(req.url) === '/api/ws';
  const credential = presentedCredential(req.headers, isWs ? (query ?? '') : undefined);
  if (credential?.kind === 'master') {
    req.aqCredential = credential;
    return;
  }
  if (credential?.kind === 'device') {
    // A paired device gets the owner's everyday powers, not the
    // master's: credential, key, and company-replace routes refuse it.
    if (isMasterOnlyRoute(req.method, decodedPathname(req.url) ?? '', credential.deviceId)) {
      await reply.code(403).send({ error: DEVICE_SCOPE_ERROR });
      return;
    }
    req.aqCredential = credential;
    return;
  }
  await reply.code(401).send({ error: 'unauthorized' });
});

app.get('/api/health', async () => ({ ok: true, name: 'agent-quarter' }));

app.get('/api/welcome', async (req) => ({
  configured: setupStatus(config, store.state).configured,
  // Lets the page show the sign-in gate WITHOUT first opening the
  // WebSocket or calling authed APIs (a spray of console 401s). It
  // reveals only whether the credential THIS request presented is
  // valid — the same answer /api/state's 401 would give.
  signedIn: presentedCredential(req.headers) !== null,
}));

// Device pairing (phone/tablet sign-in without the master key). Start,
// list and revoke sit behind the normal key/device guard; claim is the
// one key-exempt route (see the hook) because the code is the credential.
app.post('/api/pairing/start', async () => {
  const { code, expiresAt } = pairing.startPairing();
  return { code, expiresAt: new Date(expiresAt).toISOString() };
});

app.post('/api/pairing/claim', async (req, reply) => {
  const body = (req.body ?? {}) as { code?: unknown; deviceName?: unknown };
  if (typeof body.code !== 'string' || !/^\d{6}$/.test(body.code.trim())) {
    return reply.code(400).send({ error: 'Enter the six-digit pairing code shown on your computer.' });
  }
  const name = typeof body.deviceName === 'string' ? body.deviceName : '';
  const result = pairing.claim(body.code, name, req.ip);
  if ('error' in result) return reply.code(result.status).send({ error: result.error });
  const secure = req.headers['x-forwarded-proto'] === 'https' || req.protocol === 'https' ? '; Secure' : '';
  reply.header(
    'set-cookie',
    `aq_device=${encodeURIComponent(result.secret)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${DEVICE_SESSION_MAX_AGE_SECONDS}${secure}`,
  );
  store.audit('device.paired', `"${result.device.name}" paired and can now open the office`);
  store.save();
  return { ok: true, device: { id: result.device.id, name: result.device.name } };
});

app.get('/api/pairing/devices', async (req) => {
  const currentId = req.aqCredential?.kind === 'device' ? req.aqCredential.deviceId : null;
  return { devices: pairing.list().map((d) => ({ ...d, current: d.id === currentId })) };
});

app.delete('/api/pairing/devices/:id', async (req, reply) => {
  const removed = pairing.revoke((req.params as { id: string }).id);
  if (!removed) return reply.code(404).send({ error: 'That device is not paired anymore.' });
  // Revoking must also end live updates already flowing to that
  // device, not just its next request.
  terminateDeviceSockets(removed.id);
  store.audit('device.revoked', `"${removed.name}" was removed and can no longer open the office`);
  store.save();
  return { ok: true };
});
// "My office web address": the owner pastes the tunnel/VPN domain
// that already points at this computer, and that exact host/origin
// is allowed through the guard from then on — no config hand-editing.
// Saving/removing/testing are master-only (see isMasterOnlyRoute);
// the address itself is not a secret, so a paired phone may read it.
// It is stored in config.local.json only, never in company backups.
app.get('/api/office-address', async () => ({
  address: config.officeAddress?.origin ?? null,
}));

app.put('/api/office-address', async (req, reply) => {
  const body = (req.body ?? {}) as { address?: unknown };
  const parsed = parseOfficeAddress(body.address);
  if (!parsed.ok) {
    return reply.code(400).send({ error: OFFICE_ADDRESS_ERRORS[parsed.error], errorCode: parsed.error });
  }
  const previous = config.officeAddress?.origin ?? null;
  try {
    writeOfficeAddressToConfigFile(config.configPath ?? 'config.local.json', parsed.address.origin);
  } catch (err) {
    return reply.code(500).send({ error: err instanceof Error ? err.message : 'Could not save.' });
  }
  config.officeAddress = parsed.address;
  if (previous && previous !== parsed.address.origin) terminateAllDeviceSockets();
  store.audit(
    'office-address.saved',
    `Office web address set to ${parsed.address.origin}; phones may now connect through it after pairing`,
  );
  store.save();
  return { ok: true, address: parsed.address.origin };
});

app.delete('/api/office-address', async (_req, reply) => {
  const previous = config.officeAddress?.origin ?? null;
  try {
    writeOfficeAddressToConfigFile(config.configPath ?? 'config.local.json', null);
  } catch (err) {
    return reply.code(500).send({ error: err instanceof Error ? err.message : 'Could not save.' });
  }
  config.officeAddress = null;
  // Immediate: the guard refuses that host from the next request,
  // and live device sockets (which may have come through it) end now.
  terminateAllDeviceSockets();
  if (previous) {
    store.audit(
      'office-address.removed',
      `Office web address ${previous} removed; devices can no longer connect through it`,
    );
    store.save();
  }
  return { ok: true, address: null };
});

const addressTestAttempts: number[] = [];
app.post('/api/office-address/test', async (_req, reply) => {
  const address = config.officeAddress ?? null;
  if (!address) {
    return reply.code(400).send({ error: 'Save your office web address first, then test it.' });
  }
  const now = Date.now();
  while (addressTestAttempts.length && now - addressTestAttempts[0] >= 60_000) {
    addressTestAttempts.shift();
  }
  if (addressTestAttempts.length >= 5) {
    return reply
      .code(429)
      .send({ error: 'Too many address tests in a minute. Wait a moment and try again.' });
  }
  addressTestAttempts.push(now);
  // Bounded probe: only the saved address, only /api/welcome, no
  // redirects followed, no credentials (see probeOfficeAddress).
  return probeOfficeAddress(address);
});

// quarterd deployment: who may use this computer's AI agents.
// Local-only (default): only this office, quarterd dials nothing.
// Remote: the owner pastes the pairing code a named remote server
// issued; only that server may dispatch to allowlisted brains.
// Register/disconnect are master-only; status never carries the token.
app.get('/api/quarterd', async () => quarterdHost.status());

app.post('/api/quarterd/register', async (req, reply) => {
  const body = (req.body ?? {}) as { pairingCode?: unknown };
  const parsed = parsePairingCode(body.pairingCode);
  if (!parsed.ok) {
    return reply.code(400).send({ error: PAIRING_CODE_ERRORS[parsed.error], errorCode: parsed.error });
  }
  try {
    return { ok: true, ...quarterdHost.register(parsed.registration) };
  } catch (err) {
    return reply.code(500).send({ error: err instanceof Error ? err.message : 'Could not save.' });
  }
});

app.post('/api/quarterd/local-only', async (_req, reply) => {
  try {
    return { ok: true, ...quarterdHost.switchToLocalOnly() };
  } catch (err) {
    return reply.code(500).send({ error: err instanceof Error ? err.message : 'Could not save.' });
  }
});

// The browser gets active work plus the newest slice of history and
// honest totals (publicState); the full history stays in the saved
// file and is reachable through GET /api/tasks search/paging.
app.get('/api/state', async () => pushedState());

// Next runs are computed on the server, in the scheduler's own time zone
// (#36): the browser may be elsewhere, and its clock must not move a
// routine. The client renders the ISO instant and labels the server zone.
app.get('/api/routines/schedule-info', async () => ({
  timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'local',
  serverNow: new Date().toISOString(),
  nextRuns: Object.fromEntries(
    store.state.routines.map((r) => [r.id, r.enabled ? (nextRunAt(r.cron)?.toISOString() ?? null) : null]),
  ),
}));

/** Burst bound for connection tests: each API test spends a real
 *  completion, so a looping caller must not burn the key's quota.
 *  Same shape as the refresh-models bound (5/min per service). */
const testAttempts = new Map<string, number[]>();
function testBurstExceeded(key: string): boolean {
  const now = Date.now();
  const attempts = (testAttempts.get(key) ?? []).filter((at) => now - at < 60_000);
  if (attempts.length >= 5) {
    testAttempts.set(key, attempts);
    return true;
  }
  attempts.push(now);
  testAttempts.set(key, attempts);
  return false;
}
const TEST_BURST_MESSAGE =
  'Too many connection tests in a minute — each one spends a real request. Wait a moment and try again.';

// First-run setup wizard. All routes sit behind the same Origin/Host guard
// and optional AQ_TOKEN as every other /api route (onRequest hook above).
// The API key is stored only in config.local.json; status masks it to the
// last 4 characters and no response ever contains the full key.
app.get('/api/setup/status', async () => setupStatus(config, store.state));

app.post('/api/setup/save', async (req, reply) => {
  const parsed = parseBody(req.body ?? {}, SETUP_SPEC, { what: 'setup' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  try {
    return saveSetup(store, config, parsed.value as SetupInput);
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

app.post('/api/setup/test', async (req) => {
  // Always 200 with { ok, error? }: a failed probe is a normal wizard outcome.
  const parsed = parseBody(req.body ?? {}, SETUP_SPEC, { what: 'setup' });
  if ('error' in parsed) return { ok: false, error: parsed.error };
  const input = parsed.value as SetupInput;
  if (testBurstExceeded(`setup:${input.provider ?? ''}:${input.baseUrl ?? ''}`)) {
    return { ok: false, error: TEST_BURST_MESSAGE };
  }
  return testSetupConnection(input, config.setup ?? null);
});

app.post('/api/setup/apply-template', async (req, reply) => {
  const parsed = parseBody(req.body ?? {}, TEMPLATE_SPEC, { what: 'a starter company' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  try {
    return applyTemplate(
      store,
      config,
      parsed.value as { companyName?: string; template?: string; confirmReplace?: boolean },
    );
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

// AI services: connect as many subscriptions/keys as you have. Keys live
// only in config.local.json; responses mask them to the last 4 characters.
app.get('/api/services', async () => {
  const report = await serviceStatuses(config, store.state);
  broadcastIfModelWarningsChanged();
  return report;
});

app.post('/api/services/connect', async (req, reply) => {
  const parsed = parseBody(req.body ?? {}, CONNECT_SPEC, { what: 'connecting a service' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  try {
    return await connectService(store, config, parsed.value as ConnectInput, { fetchFn: fetch });
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

// Live model catalog: subscription lineups change constantly, so the
// picker/card can re-probe the account's current models any time.
// force=true is the Refresh button; without it the 5-minute TTL applies.
// A failed refresh returns the stale list labeled as such, not an error page.
app.post('/api/services/refresh-models', async (req, reply) => {
  const parsed = parseBody(req.body ?? {}, REFRESH_MODELS_SPEC, { what: 'refreshing models' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const body = parsed.value as { id?: string; force?: boolean };
  // #60: refreshing models runs the program / calls the endpoint, so
  // it only happens for a service the user actually added.
  if (body.id && isServiceJoined(config, body.id)) {
    await refreshServiceModels(config, body.id, {
      force: body.force === true,
      fetchFn: fetch,
    });
  }
  const report = await serviceStatuses(config, store.state);
  broadcastIfModelWarningsChanged();
  return report;
});

app.post('/api/services/disconnect', async (req, reply) => {
  const parsed = parseBody(req.body ?? {}, SERVICE_ID_SPEC, { what: 'disconnecting a service' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  try {
    return await disconnectService(store, config, (parsed.value as { id?: string }).id ?? '');
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

app.post('/api/services/test', async (req) => {
  const parsed = parseBody(req.body ?? {}, CONNECT_SPEC, { what: 'testing a service' });
  if ('error' in parsed) return { ok: false, message: parsed.error };
  const input = parsed.value as ConnectInput;
  if (testBurstExceeded(`service:${input.id ?? ''}:${input.baseUrl ?? ''}`)) {
    return { ok: false, message: TEST_BURST_MESSAGE };
  }
  try {
    return await testService(config, input);
  } catch (err) {
    return { ok: false, message: String(err instanceof Error ? err.message : err) };
  }
});

app.post('/api/services/default-brain', async (req, reply) => {
  const parsed = parseBody(req.body ?? {}, DEFAULT_BRAIN_SPEC, { what: 'the default brain' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  try {
    return await setDefaultBrain(store, config, (parsed.value as { modelId?: string }).modelId ?? '');
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

app.delete('/api/setup/key', async (req, reply) => {
  try {
    return deleteSetupKey(store, config);
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

// Live state push: every persisted mutation broadcasts the public
// state (active work + newest history slice + honest totals).
// The client applies it without resetting camera/form drafts and only
// falls back to slow polling while the socket is disconnected.
// The client never sends socket messages, so cap the payload far below
// the ws default (100 MiB) and bound connection count, heartbeat, and
// slow-consumer queues: a stuck or hostile local client must not grow
// server memory without limit.
await app.register(fastifyWebsocket, { options: { maxPayload: 16 * 1024 } });
const socketAlive = new WeakMap<LiveSocket, boolean>();
const heartbeat = setInterval(() => {
  for (const socket of sockets) {
    if (socketAlive.get(socket) === false) {
      socket.terminate();
      sockets.delete(socket);
      continue;
    }
    socketAlive.set(socket, false);
    try {
      socket.ping();
    } catch {
      sockets.delete(socket);
    }
  }
}, 30_000);
heartbeat.unref?.();
let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
store.onSave = () => {
  if (broadcastTimer) return;
  broadcastTimer = setTimeout(() => {
    broadcastTimer = null;
    const payload = JSON.stringify({ type: 'state', state: pushedState() });
    for (const socket of sockets) {
      if (socket.readyState !== 1) continue;
      // A client that stopped reading must not accumulate an unbounded
      // send queue; it reconnects and resyncs from the first frame.
      if (socket.bufferedAmount > 4 * 1024 * 1024) {
        socket.terminate();
        sockets.delete(socket);
        continue;
      }
      try {
        socket.send(payload);
      } catch {
        /* client gone */
      }
    }
  }, 30);
};
app.get('/api/ws', { websocket: true }, (socket, req) => {
  // AQ_TOKEN is enforced by the onRequest hook above (header or ?token=).
  // The socket remembers its credential (below) so revoking a
  // device ends its live feed, not just its next request.
  // Bound connection count as the comment above promises: one boss, a
  // few tabs — 32 is generous, and a looping local client cannot grow
  // the broadcast set without limit.
  if (sockets.size >= 32) {
    socket.close(1013);
    return;
  }
  sockets.add(socket);
  // Resolve here rather than trusting req.aqCredential: the websocket
  // plugin hands the handler its own request wrapper.
  const wsQuery = (req.query as Record<string, string> | undefined)?.token;
  socketCredential.set(
    socket,
    presentedCredential(req.headers, wsQuery ?? '') ?? req.aqCredential ?? { kind: 'master' },
  );
  socketAlive.set(socket, true);
  // The heartbeat marks sockets false and pings; without this pong
  // handler every healthy connection was terminated ~60s after connect
  // and the client silently reconnected/resynced forever.
  socket.on('pong', () => socketAlive.set(socket, true));
  socket.send(JSON.stringify({ type: 'state', state: pushedState() }));
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => sockets.delete(socket));
});

// ---- AI architect chat -------------------------------------------------
// The boss talks; the AI proposes a structured plan; nothing changes
// until the boss approves the preview in chat. Manual editing stays
// fully available everywhere — this is an additional path, not a
// replacement. Planning runs with draft-phase tool restrictions.
const SEED_BRAIN_IDS = new Set([
  'mock',
  'claude-sonnet',
  'claude-opus',
  'cursor-auto',
  'antigravity',
  'gemini-flash',
  'internal-opencode',
  'internal-openai',
]);

function architectBrains() {
  return store.state.models
    .filter((model) => model.adapter !== 'mock')
    .map((model) => {
      const svc = SERVICES.find((s) => s.modelId === model.id);
      const joined = svc
        ? isServiceJoined(config, svc.id)
        : model.id === SETUP_MODEL_ID
          ? Boolean(config.setup && config.setup.provider !== 'demo')
          : !SEED_BRAIN_IDS.has(model.id);
      const draftPlan = resolveDraftPlan(config, model);
      return {
        id: model.id,
        name: model.name,
        adapter: model.adapter,
        joined,
        usable: joined && draftPlan.kind !== 'blocked',
        blockedReason: joined && draftPlan.kind === 'blocked' ? draftPlan.error : null,
      };
    })
    .filter((brain) => brain.joined);
}

function architectBackup(label: string): string {
  const backupDir = join(config.dataDir, 'backups');
  mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  const backupFile = `org-before-${label}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
  writeFileSync(join(backupDir, backupFile), JSON.stringify(buildConfigExport(store.state), null, 2), {
    mode: 0o600,
  });
  pruneBackups(backupDir);
  return backupFile;
}

app.get('/api/architect/brains', async () => {
  const brains = architectBrains();
  const preferred = config.defaultBrainModelId ?? store.state.defaultModelId;
  const undo = readUndo(config.dataDir);
  return {
    demo: isDemoMode(config),
    brains,
    defaultBrainId:
      brains.find((b) => b.id === preferred && b.usable)?.id ?? brains.find((b) => b.usable)?.id ?? null,
    undo: undo ? { request: undo.request, at: undo.at } : null,
  };
});

const architectAttempts: number[] = [];

/**
 * Architect planning jobs (#83). Planning runs a whole AI program (the
 * server allows it 300s; an API brain up to 600s), so holding the HTTP
 * request open lost finished plans to client/proxy timeouts and to a
 * closed tab. POST now starts the job and returns its id promptly; the
 * client polls GET /api/architect/chat/:jobId. Jobs live in memory
 * only (a restart drops them, like pending plans), are bounded in
 * count, and expire — an unknown/expired id is a plain 404.
 */
interface ArchitectJob {
  id: string;
  status: 'pending' | 'done' | 'error';
  createdAt: number;
  result?: Record<string, unknown>;
  error?: string;
}
const architectJobs = new Map<string, ArchitectJob>();
const MAX_ARCHITECT_JOBS = 20;
const ARCHITECT_JOB_TTL_MS = 30 * 60_000;

function pruneArchitectJobs(now: number): void {
  for (const [id, job] of architectJobs) {
    if (now - job.createdAt > ARCHITECT_JOB_TTL_MS) architectJobs.delete(id);
  }
  // Bound the count: oldest finished jobs go first; a pending job is
  // never evicted out from under a polling client.
  while (architectJobs.size >= MAX_ARCHITECT_JOBS) {
    const finished = [...architectJobs.values()].find((job) => job.status !== 'pending');
    if (!finished) break;
    architectJobs.delete(finished.id);
  }
}

app.post('/api/architect/chat', async (req, reply) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const allowed = new Set(['message', 'brainId', 'history', 'pendingPlanId']);
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) return reply.code(400).send({ error: `Unknown field: ${key}` });
  }
  const message = body.message;
  if (typeof message !== 'string' || !message.trim() || message.length > MAX_CHAT_MESSAGE_CHARS) {
    return reply
      .code(400)
      .send({ error: `Write a message first (up to ${MAX_CHAT_MESSAGE_CHARS} characters).` });
  }
  const history: { role: 'user' | 'assistant'; content: string }[] = [];
  if (body.history !== undefined) {
    if (!Array.isArray(body.history) || body.history.length > 24) {
      return reply.code(400).send({ error: 'Chat history is too long; start a fresh chat.' });
    }
    for (const entry of body.history) {
      const item = entry as Record<string, unknown>;
      if (
        !item ||
        (item.role !== 'user' && item.role !== 'assistant') ||
        typeof item.content !== 'string' ||
        item.content.length > 4000
      ) {
        return reply.code(400).send({ error: 'Chat history is not readable; start a fresh chat.' });
      }
      history.push({ role: item.role, content: item.content });
    }
  }
  if (isDemoMode(config)) {
    return { demo: true, reply: null, plan: null };
  }
  const brains = architectBrains().filter((b) => b.usable);
  if (brains.length === 0) return { demo: false, noBrain: true, reply: null, plan: null };
  const brainId =
    typeof body.brainId === 'string' && brains.some((b) => b.id === body.brainId)
      ? body.brainId
      : (brains.find((b) => b.id === (config.defaultBrainModelId ?? store.state.defaultModelId))?.id ??
        brains[0].id);
  const model = store.state.models.find((m) => m.id === brainId);
  if (!model) return reply.code(400).send({ error: 'That AI brain does not exist.' });

  const now = Date.now();
  while (architectAttempts.length && now - architectAttempts[0] > 60_000) architectAttempts.shift();
  if (architectAttempts.length >= 10) {
    return reply
      .code(429)
      .send({ error: 'That is a lot of planning calls in one minute. Wait a moment, then ask again.' });
  }
  pruneArchitectJobs(now);
  if (architectJobs.size >= MAX_ARCHITECT_JOBS) {
    return reply.code(429).send({
      error: 'Too many planning calls are already running. Wait for one to finish, then ask again.',
    });
  }
  architectAttempts.push(now);

  const pending = typeof body.pendingPlanId === 'string' ? getPlan(body.pendingPlanId) : undefined;
  const conversation = history
    .slice(-12)
    .map((h) => `${h.role === 'user' ? 'Boss' : 'Architect'}: ${h.content}`)
    .join('\n');
  const prompt = [
    architectSystemPrompt(store.state),
    pending
      ? `\nPending plan awaiting approval (revise this whole plan if the boss asks for a change):\n${JSON.stringify({ ops: pending.ops })}`
      : '',
    conversation ? `\nConversation so far:\n${conversation}` : '',
    `\nBoss: ${message.trim()}`,
  ].join('\n');
  const request = message.trim();

  const job: ArchitectJob = { id: newId('archjob'), status: 'pending', createdAt: now };
  architectJobs.set(job.id, job);
  // Fire and forget: the job record is the delivery mechanism, so a
  // client that disconnects or reloads can still collect the plan
  // while the job lives. Failures land on the job, never unhandled.
  void (async () => {
    try {
      const cwd = join(config.dataDir, 'workspaces', 'architect');
      mkdirSync(cwd, { recursive: true });
      const result = await runBrainPrompt(config, model, prompt, cwd);
      if (!result.ok) {
        job.status = 'error';
        job.error = `The planning brain could not answer: ${result.error ?? 'unknown error'} Nothing was changed.`;
        return;
      }
      const parsed = parseArchitectReply(result.output);
      if ('error' in parsed) {
        job.status = 'error';
        job.error = parsed.error;
        return;
      }
      if (parsed.ops.length === 0) {
        job.status = 'done';
        job.result = {
          demo: false,
          reply: parsed.reply || 'Okay.',
          plan: null,
          brainId,
          brainName: model.name,
        };
        return;
      }
      const simulated = simulatePlan(store.state, parsed.ops, undefined, (brainId) =>
        knownModelsForBrain(config, brainId),
      );
      if ('error' in simulated) {
        job.status = 'done';
        job.result = {
          demo: false,
          reply: parsed.reply,
          plan: null,
          planError: simulated.error,
          brainId,
          brainName: model.name,
        };
        return;
      }
      const plan = {
        id: newId('plan'),
        request,
        brainId,
        brainName: model.name,
        ops: simulated.ops,
        preview: simulated.result.preview,
        fingerprint: companyFingerprint(store.state),
        createdAt: new Date().toISOString(),
      };
      storePlan(plan);
      job.status = 'done';
      job.result = {
        demo: false,
        reply: parsed.reply,
        brainId,
        brainName: model.name,
        plan: { id: plan.id, preview: plan.preview, createdAt: plan.createdAt },
      };
    } catch (err) {
      job.status = 'error';
      job.error = `The planning brain could not answer: ${err instanceof Error ? err.message : String(err)} Nothing was changed.`;
    }
  })();
  return reply.code(202).send({ jobId: job.id, status: 'pending' });
});

app.get('/api/architect/chat/:jobId', async (req, reply) => {
  pruneArchitectJobs(Date.now());
  const job = architectJobs.get((req.params as { jobId: string }).jobId);
  if (!job) {
    return reply.code(404).send({
      error:
        'That planning request is no longer available (it may have expired, or the app restarted). Ask again for a fresh plan.',
    });
  }
  if (job.status === 'pending') return { jobId: job.id, status: 'pending' };
  if (job.status === 'error') return { jobId: job.id, status: 'error', error: job.error };
  return { jobId: job.id, status: 'done', ...job.result };
});

app.post('/api/architect/apply', async (req, reply) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(body)) {
    if (key !== 'planId' && key !== 'selected') {
      return reply.code(400).send({ error: `Unknown field: ${key}` });
    }
  }
  if (typeof body.planId !== 'string') return reply.code(400).send({ error: 'planId is required.' });
  let selected: number[] | undefined;
  if (body.selected !== undefined) {
    if (
      !Array.isArray(body.selected) ||
      body.selected.length > 40 ||
      body.selected.some((v) => typeof v !== 'number' || !Number.isInteger(v) || v < 0)
    ) {
      return reply.code(400).send({ error: 'selected must be a list of change numbers.' });
    }
    selected = [...new Set(body.selected as number[])];
  }
  const plan = getPlan(body.planId);
  if (!plan) {
    return reply.code(404).send({
      error: 'That preview is no longer available (the app may have restarted). Ask again for a fresh plan.',
    });
  }
  const result = applyPlan(
    store,
    config.dataDir,
    plan,
    selected,
    architectBackup,
    (sim) => {
      const notes: string[] = [];
      for (const taskId of sim.cancels) {
        try {
          cancelTask(store, taskId);
          notes.push('cancelled');
        } catch (err) {
          notes.push(`cancel failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      for (const dispatch of sim.dispatches) {
        try {
          createTask(store, config, { ...dispatch, source: 'manual' });
          notes.push('dispatched');
        } catch (err) {
          notes.push(`dispatch failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      if (notes.length) store.save();
      return notes;
    },
    (brainId) => knownModelsForBrain(config, brainId),
  );
  if ('error' in result)
    return reply
      .code(result.stale ? 409 : 400)
      .send({ error: result.error, stale: result.stale, preview: result.preview });
  return result;
});

app.post('/api/architect/reject', async (req) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  if (typeof body.planId === 'string') dropPlan(body.planId);
  return { ok: true };
});

app.post('/api/architect/undo', async (req, reply) => {
  const parsed = parseBody(req.body ?? {}, EMPTY_ACTION_SPEC, { what: 'undoing an AI change' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const result = undoLastPlan(store, config.dataDir, architectBackup);
  if ('error' in result) return reply.code(400).send({ error: result.error });
  return result;
});

app.patch('/api/theme', async (req, reply) => {
  // PATCH merges into the current theme; unknown/empty patches are 400,
  // never a silent reset to defaults.
  const result = validateTheme(req.body ?? {}, { base: store.state.theme, strict: true });
  if ('error' in result) return reply.code(400).send({ error: result.error });
  store.state.theme = result.theme;
  store.audit('theme.updated', `Office scenery changed (${result.theme.presetId})`);
  store.save();
  return result.theme;
});

// First launch after an upgrade/migration shows a plain notice in
// the UI; dismissing it is a normal authenticated mutation.
app.post('/api/upgrade-notice/dismiss', async () => {
  if (store.state.meta?.upgradeNotice) {
    const { upgradeNotice: _dismissed, ...meta } = store.state.meta;
    store.state.meta = meta;
    store.save();
  }
  return { ok: true };
});

// Saved office designs: compositions the boss (or the AI architect)
// made from the shape/color blocks, kept by name. Saving snapshots
// the current theme; applying one is a normal theme PATCH from the
// client, so it goes through the same validation as any edit.
app.post('/api/theme/presets', async (req, reply) => {
  const parsed = parseBody(
    req.body ?? {},
    {
      name: { kind: 'string', max: 60, nonEmpty: true },
      // Strict boolean via parseBody: the string "false" is a 400, never
      // a truthy confirm (#92).
      confirmReplace: { kind: 'boolean' },
    },
    { required: ['name'], what: 'saving an office design' },
  );
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const name = (parsed.value.name as string).trim();
  const presets = store.state.themePresets ?? [];
  const existing = presets.find((p) => p.name.toLowerCase() === name.toLowerCase());
  // #92: replacing a saved design must be explicit for every caller,
  // not only the UI (which confirms first, then sends confirmReplace).
  // A same-name save without it changes nothing.
  if (existing && parsed.value.confirmReplace !== true) {
    return reply.code(409).send({
      error:
        `A saved design named "${existing.name}" already exists. ` +
        'Saving would replace it — confirm the replacement, or save under a different name. ' +
        'Nothing was changed.',
    });
  }
  if (!existing && presets.length >= MAX_SAVED_PRESETS) {
    return reply.code(400).send({
      error: `You already have ${MAX_SAVED_PRESETS} saved designs. Delete one before saving another.`,
    });
  }
  const preset = {
    id: existing?.id ?? newId('design'),
    name,
    theme: themeFromState(store.state.theme),
  };
  store.state.themePresets = existing
    ? presets.map((p) => (p.id === existing.id ? preset : p))
    : [...presets, preset];
  store.audit('theme.preset_saved', `Office design saved as "${name}"`);
  store.save();
  return preset;
});

app.delete('/api/theme/presets/:id', async (req, reply) => {
  const { id } = req.params as { id: string };
  const presets = store.state.themePresets ?? [];
  const target = presets.find((p) => p.id === id);
  if (!target) return reply.code(404).send({ error: 'That saved design does not exist.' });
  store.state.themePresets = presets.filter((p) => p.id !== id);
  store.audit('theme.preset_deleted', `Saved office design "${target.name}" deleted`);
  store.save();
  return { ok: true };
});

// Search/page the full task history (the state push only carries
// active work plus the newest finished slice). Query values are
// validated strictly: unknown parameters and malformed numbers are
// refused instead of silently coerced.
const TASK_STATUSES = new Set([
  'queued',
  'awaiting_approval',
  'running',
  'needs_verification',
  ...TERMINAL_STATUSES,
]);
app.get('/api/tasks', async (req, reply) => {
  const query = (req.query ?? {}) as Record<string, unknown>;
  const allowed = new Set(['q', 'employeeId', 'statuses', 'offset', 'limit']);
  for (const key of Object.keys(query)) {
    if (!allowed.has(key)) return reply.code(400).send({ error: `Unknown query parameter "${key}".` });
  }
  const text = (key: string, max: number): string | undefined | null => {
    const value = query[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length > max) return null;
    return value;
  };
  const q = text('q', 200);
  const employeeId = text('employeeId', 100);
  const statusesRaw = text('statuses', 200);
  if (q === null || employeeId === null || statusesRaw === null) {
    return reply.code(400).send({ error: 'Search text is too long.' });
  }
  const statuses = statusesRaw ? statusesRaw.split(',').filter(Boolean) : undefined;
  if (statuses?.some((s) => !TASK_STATUSES.has(s as never))) {
    return reply.code(400).send({ error: 'Unknown task status in the search.' });
  }
  const number = (key: string): number | undefined | null => {
    const value = query[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || !/^\d{1,7}$/.test(value)) return null;
    return Number(value);
  };
  const offset = number('offset');
  const limit = number('limit');
  if (offset === null || limit === null) {
    return reply.code(400).send({ error: 'Page numbers must be plain whole numbers.' });
  }
  return queryTasks(
    store.state,
    { q, employeeId, statuses: statuses as never, offset, limit },
    store.archivedTasks(),
  );
});

// Download the whole task history (live + archived) as one file.
// Behind the same Host/Origin/token guard as every /api route — the
// export carries full prompts, drafts and results. Registered before
// /api/tasks/:id so "export" is never read as a task id.
app.get('/api/tasks/export', async (req, reply) => {
  const query = (req.query ?? {}) as Record<string, unknown>;
  for (const key of Object.keys(query)) {
    if (key !== 'format') return reply.code(400).send({ error: `Unknown query parameter "${key}".` });
  }
  const format = query.format ?? 'json';
  if (format !== 'json' && format !== 'csv') {
    return reply.code(400).send({ error: 'History can be downloaded as json or csv.' });
  }
  const history = buildTaskHistoryExport(store.state, store.archivedTasks());
  const day = history.exportedAt.slice(0, 10);
  reply.header('content-disposition', `attachment; filename="agent-quarter-task-history-${day}.${format}"`);
  if (format === 'csv') {
    reply.header('content-type', 'text/csv; charset=utf-8');
    return taskHistoryToCsv(history);
  }
  reply.header('content-type', 'application/json; charset=utf-8');
  return JSON.stringify(history, null, 2);
});

// One task with its full text (the push trims finished tasks to a
// preview; the detail view fetches the real thing before showing it).
app.get('/api/tasks/:id', async (req, reply) => {
  const { id } = req.params as { id: string };
  const task = store.state.tasks.find((x) => x.id === id) ?? store.archivedTasks().find((x) => x.id === id);
  if (!task) return reply.code(404).send({ error: 'That task no longer exists.' });
  return task;
});

app.post('/api/tasks', async (req, reply) => {
  const parsed = parseBody(req.body, TASK_SPEC, { required: ['title', 'employeeId'], what: 'a task' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const body = parsed.value as {
    title: string;
    prompt?: string;
    employeeId: string;
    outward?: boolean;
    confidential?: boolean;
    modelOverrideId?: string | null;
    flowEmployeeIds?: string[];
  };
  // Bound active work: every mutation rewrites and rebroadcasts state,
  // so an unbounded queue (buggy client, injected agent) is an O(n^2)
  // disk/network amplifier. 500 active tasks is far beyond a person.
  const activeCount = store.state.tasks.filter((task) => isActiveTask(task)).length;
  if (activeCount >= 500) {
    return reply.code(429).send({
      error:
        'Too many tasks are already waiting or running (500). Let some finish, or cancel queued ones, then try again.',
    });
  }
  try {
    const task = createTask(store, config, {
      title: body.title,
      prompt: body.prompt ?? body.title,
      employeeId: body.employeeId,
      outward: body.outward,
      confidential: body.confidential,
      modelOverrideId: body.modelOverrideId ?? null,
      flowEmployeeIds: body.flowEmployeeIds,
    });
    return task;
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

// Approval actions name the approval the boss read: a stale tab holding
// an older draft gets a plain 409 instead of approving a newer draft
// unseen. Other actions take no fields; unknown ones are refused.
function approvalAction(approve: boolean) {
  return async (
    req: { params: unknown; body: unknown },
    reply: {
      code: (n: number) => { send: (b: unknown) => unknown };
    },
  ) => {
    // approvalId is required, not optional: a caller that does not name
    // the draft it read (stale tab, script, paired device) must not be
    // able to approve whatever draft happens to be pending now.
    const parsed = parseBody(req.body ?? {}, APPROVAL_ACTION_SPEC, {
      required: ['approvalId'],
      what: 'an approval decision',
    });
    if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
    try {
      return decideApproval(
        store,
        config,
        (req.params as { id: string }).id,
        approve,
        parsed.value.approvalId as string,
      );
    } catch (err) {
      const message = String(err instanceof Error ? err.message : err);
      if (message.startsWith('STALE_APPROVAL: ')) {
        return reply.code(409).send({ error: message.slice('STALE_APPROVAL: '.length) });
      }
      return reply.code(400).send({ error: message });
    }
  };
}
app.post('/api/tasks/:id/approve', approvalAction(true));
app.post('/api/tasks/:id/reject', approvalAction(false));

function emptyAction(what: string, run: (id: string) => unknown) {
  return async (
    req: { params: unknown; body: unknown },
    reply: {
      code: (n: number) => { send: (b: unknown) => unknown };
    },
  ) => {
    const parsed = parseBody(req.body ?? {}, EMPTY_ACTION_SPEC, { what });
    if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
    try {
      return run((req.params as { id: string }).id);
    } catch (err) {
      return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
    }
  };
}
app.post(
  '/api/tasks/:id/retry-approval',
  emptyAction('an approval retry', (id) => retryApproval(store, id)),
);
app.post(
  '/api/tasks/:id/verified-done',
  emptyAction('marking a task done', (id) => resolveNeedsVerification(store, id, 'done')),
);
app.post(
  '/api/tasks/:id/close-without-doing',
  emptyAction('closing a task', (id) => resolveNeedsVerification(store, id, 'closed')),
);
app.post(
  '/api/tasks/:id/cancel',
  emptyAction('cancelling a task', (id) => cancelTask(store, id)),
);
app.post(
  '/api/tasks/:id/redispatch',
  emptyAction('dispatching a task again', (id) => redispatchTask(store, config, id)),
);

// Boss passes work to another employee by hand, with a note. The
// chain rules (confidential eligibility, hop cap, running refusal)
// live in dispatch.passTask and answer in plain words.
app.post('/api/tasks/:id/pass', async (req, reply) => {
  const parsed = parseBody(req.body ?? {}, PASS_TASK_SPEC, {
    required: ['toEmployeeId'],
    what: 'passing a task',
  });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  try {
    return passTask(
      store,
      config,
      (req.params as { id: string }).id,
      parsed.value.toEmployeeId as string,
      (parsed.value.note as string | undefined) ?? '',
    );
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

app.patch('/api/employees/:id', async (req, reply) => {
  const employee = store.state.employees.find((e) => e.id === (req.params as { id: string }).id);
  if (!employee) return reply.code(404).send({ error: 'Employee not found' });
  const parsed = parseBody(req.body, EMPLOYEE_SPEC, { partial: true, what: 'an employee' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const body = parsed.value as Partial<Employee>;
  if (body.departmentId !== undefined && !store.state.departments.some((d) => d.id === body.departmentId)) {
    return reply.code(400).send({ error: 'That department does not exist.' });
  }
  if (body.defaultModelId !== undefined && !store.state.models.some((m) => m.id === body.defaultModelId)) {
    return reply.code(400).send({ error: 'That AI brain does not exist. Choose one from the catalog.' });
  }
  if (body.modelName !== undefined && body.modelName !== null) {
    const nameError = modelNameError(String(body.modelName));
    if (nameError) return reply.code(400).send({ error: nameError });
  }
  const wsError = workspaceError(body.workspace);
  if (wsError) return reply.code(400).send({ error: wsError });
  if (body.managerId !== undefined) {
    const simulated = store.state.employees.map((e) =>
      e.id === employee.id ? { ...e, managerId: body.managerId ?? null } : e,
    );
    const loopError = validateReportingLines(simulated);
    if (loopError) return reply.code(400).send({ error: loopError });
  }
  // A specific model name belongs to one service (#58): moving to a
  // different brain without naming a model for it clears the old one.
  // (The form sends both fields, already cleared; a quick brain switch
  // sends only defaultModelId.)
  if (
    body.defaultModelId !== undefined &&
    body.defaultModelId !== employee.defaultModelId &&
    body.modelName === undefined
  ) {
    moveEmployeeToBrain(employee, body.defaultModelId);
  }
  // Moving departments takes not-yet-finished tasks along, so their
  // confidential/allowed-runtime policy follows the employee instead of
  // silently keeping the old department's rules.
  if (body.departmentId !== undefined && body.departmentId !== employee.departmentId) {
    moveEmployeeToDepartment(store.state, employee, body.departmentId, (action, detail) =>
      store.audit(action, detail),
    );
  }
  for (const key of [
    'name',
    'title',
    'departmentId',
    'managerId',
    'defaultModelId',
    'modelName',
    'workspace',
    'instructions',
    'isLead',
    'color',
  ] as const) {
    if (body[key] !== undefined) {
      // A null modelName clears the specific model; store undefined,
      // not a null the Employee type never promised. Blank standing
      // instructions likewise clear to undefined.
      const value =
        key === 'modelName' && body[key] === null
          ? undefined
          : key === 'instructions' && !(body[key] as string).trim()
            ? undefined
            : body[key];
      Object.assign(employee, { [key]: value });
    }
  }
  const modelIds = new Set(store.state.models.map((m) => m.id));
  if (body.allowedModelIds) employee.allowedModelIds = body.allowedModelIds.filter((id) => modelIds.has(id));
  if (body.fallbackModelIds)
    employee.fallbackModelIds = body.fallbackModelIds.filter((id) => modelIds.has(id));
  // Choosing a default brain also allows it (#38): a catalog model added
  // after this employee must not fail every task as "not allowed".
  if (!employee.allowedModelIds.includes(employee.defaultModelId)) {
    employee.allowedModelIds.push(employee.defaultModelId);
  }
  // A chosen backup brain must actually be usable: allow it, and
  // never list the default as its own backup (it would run twice).
  employee.fallbackModelIds = [...new Set(employee.fallbackModelIds)].filter(
    (id) => id !== employee.defaultModelId,
  );
  for (const id of employee.fallbackModelIds) {
    if (!employee.allowedModelIds.includes(id)) employee.allowedModelIds.push(id);
  }
  store.audit('employee.updated', `${employee.name} settings updated`);
  store.save();
  return employee;
});

app.post('/api/employees', async (req, reply) => {
  // #65: the same caps restore enforces, so the app can never save a
  // company its own backup refuses to bring back.
  if (store.state.employees.length >= MAX_EMPLOYEES) {
    return reply
      .code(400)
      .send({ error: `This company already has the maximum of ${MAX_EMPLOYEES} employees.` });
  }
  const parsed = parseBody(req.body, EMPLOYEE_SPEC, {
    required: ['name', 'departmentId'],
    what: 'an employee',
  });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const body = parsed.value as Partial<Employee> & { name: string; departmentId: string };
  if (body.managerId && !store.state.employees.some((e) => e.id === body.managerId)) {
    return reply.code(400).send({ error: 'That manager does not exist.' });
  }
  if (!store.state.departments.some((d) => d.id === body.departmentId)) {
    return reply.code(400).send({ error: 'That department does not exist.' });
  }
  const modelIds = new Set(store.state.models.map((m) => m.id));
  if (body.defaultModelId !== undefined && !modelIds.has(body.defaultModelId)) {
    return reply.code(400).send({ error: 'That AI brain does not exist. Choose one from the catalog.' });
  }
  if (body.modelName) {
    const nameError = modelNameError(body.modelName);
    if (nameError) return reply.code(400).send({ error: nameError });
  }
  const wsError = workspaceError(body.workspace);
  if (wsError) return reply.code(400).send({ error: wsError });
  const configuredDefault =
    config.defaultBrainModelId && modelIds.has(config.defaultBrainModelId)
      ? config.defaultBrainModelId
      : store.state.defaultModelId && modelIds.has(store.state.defaultModelId)
        ? store.state.defaultModelId
        : undefined;
  const defaultModelId =
    body.defaultModelId ?? configuredDefault ?? (modelIds.has('mock') ? 'mock' : store.state.models[0]?.id);
  if (!defaultModelId) return reply.code(400).send({ error: 'Add an AI brain first.' });
  const allowedModelIds = (body.allowedModelIds ?? store.state.models.map((m) => m.id)).filter((id) =>
    modelIds.has(id),
  );
  if (!allowedModelIds.includes(defaultModelId)) allowedModelIds.push(defaultModelId);
  const fallbackModelIds = [
    ...new Set((body.fallbackModelIds ?? []).filter((id) => modelIds.has(id))),
  ].filter((id) => id !== defaultModelId);
  for (const id of fallbackModelIds) {
    if (!allowedModelIds.includes(id)) allowedModelIds.push(id);
  }
  const employee: Employee = {
    id: newId('emp'),
    name: body.name,
    title: body.title ?? 'Specialist',
    departmentId: body.departmentId,
    managerId: body.managerId ?? null,
    isLead: body.isLead ?? false,
    defaultModelId,
    modelName: body.modelName?.trim() || undefined,
    allowedModelIds,
    // No implicit mock fallback: a failed real run must fail visibly.
    fallbackModelIds,
    workspace: body.workspace ?? '',
    instructions: body.instructions?.trim() ? body.instructions : undefined,
    status: 'idle',
    currentTaskId: null,
    color: body.color ?? '#577590',
  };
  store.state.employees.push(employee);
  store.audit('employee.created', `New employee ${employee.name}`);
  store.save();
  return employee;
});

app.post('/api/departments', async (req, reply) => {
  if (store.state.departments.length >= MAX_DEPARTMENTS) {
    return reply
      .code(400)
      .send({ error: `This company already has the maximum of ${MAX_DEPARTMENTS} departments.` });
  }
  const parsed = parseBody(req.body, DEPARTMENT_SPEC, { required: ['name'], what: 'a department' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const body = parsed.value as Partial<Department> & { name: string };
  const department: Department = {
    id: newId('dept'),
    name: body.name,
    floor: body.floor ?? 1,
    color: body.color ?? '#577590',
    description: body.description ?? '',
    confidentialOnlyInternal: body.confidentialOnlyInternal ?? false,
    allowedAdapters: body.allowedAdapters ?? [],
  };
  store.state.departments.push(department);
  store.audit('department.created', `New department ${department.name} (${department.floor}F)`);
  store.save();
  return department;
});

app.patch('/api/departments/:id', async (req, reply) => {
  const department = store.state.departments.find((d) => d.id === (req.params as { id: string }).id);
  if (!department) return reply.code(404).send({ error: 'Department not found' });
  const parsed = parseBody(req.body, DEPARTMENT_SPEC, { partial: true, what: 'a department' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const body = parsed.value as Partial<Department>;
  // Relaxing the confidential rule applies to new work only: pin the
  // internal-only stamp on tasks already in flight before flipping it.
  if (department.confidentialOnlyInternal && body.confidentialOnlyInternal === false) {
    pinConfidentialBeforeRelax(store.state, department, (a, d) => store.audit(a, d));
  }
  for (const key of [
    'name',
    'floor',
    'color',
    'description',
    'confidentialOnlyInternal',
    'allowedAdapters',
  ] as const) {
    if (body[key] !== undefined) Object.assign(department, { [key]: body[key] });
  }
  // Employees follow their department to the new floor automatically (floor lives on the department).
  for (const task of store.state.tasks) {
    if (task.departmentId === department.id && isActiveTask(task)) {
      task.updatedAt = new Date().toISOString();
    }
  }
  store.audit('department.updated', `${department.name} (${department.floor}F) settings updated`);
  store.save();
  return department;
});

app.delete('/api/departments/:id', async (req, reply) => {
  // Deleting a department deletes its employees too (explicitly confirmed
  // in the UI with everyone named). Running tasks block it; queued and
  // awaiting-approval tasks are cancelled and their approvals closed.
  const result = deleteDepartmentCascade(store.state, (req.params as { id: string }).id, (a, d) =>
    store.audit(a, d),
  );
  if ('error' in result) {
    const code = result.error === 'Department not found' ? 404 : 400;
    return reply.code(code).send({ error: result.error });
  }
  store.save();
  return { ok: true, ...result.summary };
});

app.delete('/api/employees/:id', async (req, reply) => {
  const id = (req.params as { id: string }).id;
  const employee = store.state.employees.find((e) => e.id === id);
  if (!employee) return reply.code(404).send({ error: 'Employee not found' });
  if (
    employee.status === 'working' ||
    store.state.tasks.some((t) => t.employeeId === id && isActiveTask(t))
  ) {
    return reply.code(400).send({
      error:
        'Employee has tasks still in progress (including one that may already have acted and needs checking) and cannot be deleted yet',
    });
  }
  // Direct reports move up to the deleted employee's manager.
  for (const e of store.state.employees) {
    if (e.managerId === id) e.managerId = employee.managerId;
  }
  // Routines of the deleted employee are disabled, not left enabled to
  // fire at nobody (#53) — same as department deletion. They stay in the
  // export, and import drops them by name (see config/import).
  // #95: if the employee sat in a confidential department, pin the mark
  // on their routines before the flag's protection disappears with them.
  const employeeDept = store.state.departments.find((d) => d.id === employee.departmentId);
  if (employeeDept?.confidentialOnlyInternal) {
    pinRoutinesConfidential(
      store.state.routines.filter((r) => r.employeeId === id),
      (a, d) => store.audit(a, d),
      `its employee ${employee.name} was deleted from confidential department ${employeeDept.name}, but this routine started under that rule`,
    );
  }
  const disabledRoutines: string[] = [];
  for (const routine of store.state.routines) {
    if (routine.employeeId === id && routine.enabled) {
      routine.enabled = false;
      disabledRoutines.push(routine.name);
      store.audit(
        'routine.disabled',
        `"${routine.name}" disabled: its employee ${employee.name} was deleted`,
      );
    }
  }
  store.state.employees = store.state.employees.filter((e) => e.id !== id);
  store.audit('employee.deleted', `Deleted employee ${employee.name}`);
  store.save();
  return { ok: true, disabledRoutines };
});

/** Export org configuration (departments/employees/models/routines) without secrets. */
app.get('/api/config/export', async () => buildConfigExport(store.state));

app.post('/api/config/import', async (req, reply) => {
  const raw = (req.body ?? {}) as {
    companyName?: unknown;
    defaultModelId?: unknown;
    theme?: unknown;
  };
  // A backup file is untrusted input: rebuild every entity from a field
  // whitelist with type checks, duplicate-id refusal, and count caps, and
  // never let the file grant the confidential-routing `internal` mark to
  // a model this machine does not already trust as internal.
  const trustedInternal = new Map(
    store.state.models
      .filter((m) => m.internal)
      .map((m) => [m.id, { adapter: m.adapter, model: m.model }] as const),
  );
  const clean = sanitizeImport(req.body, trustedInternal);
  if ('error' in clean) {
    return reply.code(400).send({ error: `Invalid import: ${clean.error}` });
  }
  if (
    raw.defaultModelId !== undefined &&
    raw.defaultModelId !== null &&
    typeof raw.defaultModelId !== 'string'
  ) {
    return reply.code(400).send({ error: 'Invalid import: defaultModelId must be text' });
  }
  const body = {
    companyName: raw.companyName,
    defaultModelId: raw.defaultModelId as string | null | undefined,
    theme: raw.theme,
    departments: clean.departments,
    employees: clean.employees,
    models: clean.models,
    routines: clean.routines,
  };
  const loopError = validateReportingLines(body.employees);
  if (loopError) return reply.code(400).send({ error: `Invalid import: ${loopError}` });
  const deptIds = new Set(body.departments.map((d) => d.id));
  const modelIds = new Set(body.models.map((m) => m.id));
  const existingModels = new Map(store.state.models.map((m) => [m.id, m]));
  // Old exports name the legacy `setup-model` brain (#56). Unless a live
  // legacy setup still backs it locally, that entry has no endpoint/key
  // behind it and every task would fail — remap its references to a
  // connected service brain (or the imported/current default, else mock)
  // and drop the dead entry, naming the remap in the response.
  const setupModelBacked =
    config.setup != null && config.setup.provider !== 'demo' && existingModels.has(SETUP_MODEL_ID);
  const referencesSetupModel =
    body.defaultModelId === SETUP_MODEL_ID ||
    body.employees.some(
      (e) =>
        e.defaultModelId === SETUP_MODEL_ID ||
        (e.allowedModelIds ?? []).includes(SETUP_MODEL_ID) ||
        (e.fallbackModelIds ?? []).includes(SETUP_MODEL_ID),
    );
  const joinedBrainIds = SERVICES.filter(
    (svc) => svc.kind !== 'demo' && config.services?.[svc.id]?.connectedAt,
  ).map((svc) => svc.modelId);
  const setupModelTarget =
    referencesSetupModel && !setupModelBacked
      ? [
          config.defaultBrainModelId,
          ...joinedBrainIds,
          body.defaultModelId,
          store.state.defaultModelId,
          'mock',
          ...body.models.map((m) => m.id),
        ].find(
          (id): id is string =>
            Boolean(id) && id !== SETUP_MODEL_ID && (modelIds.has(id!) || joinedBrainIds.includes(id!)),
        )
      : undefined;
  if (referencesSetupModel && !setupModelBacked && !setupModelTarget) {
    return reply.code(400).send({
      error:
        'Invalid import: employees use the old "setup-model" brain, but the import contains no other brain to move them to. Add a brain (or connect an AI service) and import again.',
    });
  }
  const remapModelId = (id: string): string =>
    id === SETUP_MODEL_ID && setupModelTarget ? setupModelTarget : id;
  const effectiveModelIds = new Set([...modelIds].filter((id) => setupModelBacked || id !== SETUP_MODEL_ID));
  if (setupModelBacked) effectiveModelIds.add(SETUP_MODEL_ID);
  if (setupModelTarget) effectiveModelIds.add(setupModelTarget);
  // Connected-service brains are restored after import (#50), so references
  // to them stay valid even when the import omitted the entry.
  for (const id of joinedBrainIds) effectiveModelIds.add(id);
  for (const e of body.employees) {
    if (!deptIds.has(e.departmentId)) {
      return reply
        .code(400)
        .send({ error: `Employee ${e.name} references missing department: ${e.departmentId}` });
    }
    if (!effectiveModelIds.has(remapModelId(e.defaultModelId))) {
      return reply
        .code(400)
        .send({ error: `Employee ${e.name} references missing default model: ${e.defaultModelId}` });
    }
  }
  // Refuse imports while any task is still in progress (round 24,
  // same rule template replace already had): restoring replaces
  // every employee with an idle copy, so a running task's employee
  // would read idle mid-run and a queued/awaiting task could execute
  // on a different brain than the one its draft was approved under.
  // Naming the work lets a non-technical user finish or cancel it
  // first instead of guessing why the restore was refused.
  const importedEmployeeIds = new Set(body.employees.map((e) => e.id));
  const inProgress = store.state.tasks.filter((t) => isActiveTask(t));
  if (inProgress.length > 0) {
    const statusWord: Record<string, string> = {
      queued: 'waiting to start',
      running: 'running now',
      awaiting_approval: 'waiting for your approval',
      needs_verification: 'needs checking (it may already have acted)',
    };
    const named = inProgress
      .slice(0, 5)
      .map((t) => `"${t.title}" (${statusWord[t.status] ?? t.status})`)
      .join(', ');
    const more = inProgress.length > 5 ? `, and ${inProgress.length - 5} more` : '';
    return reply.code(409).send({
      error:
        `Restore not applied: ${inProgress.length} task(s) are still in progress — ${named}${more}. ` +
        'Replacing the company now would change the employee and brain under that work. ' +
        'Let them finish, or cancel/reject them, then restore again. Nothing was changed.',
    });
  }
  // Validate EVERYTHING before the first assignment (#34): a refused
  // import must leave the company exactly as it was.
  let importedTheme: OfficeState['theme'];
  if (body.theme !== undefined) {
    const themeResult = validateTheme(body.theme);
    if ('error' in themeResult)
      return reply.code(400).send({ error: `Invalid import: ${themeResult.error}` });
    importedTheme = themeResult.theme;
  }
  let importedPresets: OfficeState['themePresets'];
  const rawPresets = (req.body as Record<string, unknown> | null)?.themePresets;
  if (rawPresets !== undefined) {
    const presetsResult = validateSavedPresets(rawPresets);
    if ('error' in presetsResult)
      return reply.code(400).send({ error: `Invalid import: ${presetsResult.error}` });
    importedPresets = presetsResult.presets;
  }
  if (
    body.defaultModelId !== undefined &&
    body.defaultModelId !== null &&
    !effectiveModelIds.has(remapModelId(body.defaultModelId))
  ) {
    return reply
      .code(400)
      .send({ error: `Invalid import: default brain does not exist in the import: ${body.defaultModelId}` });
  }
  if (body.routines !== undefined && !Array.isArray(body.routines)) {
    return reply.code(400).send({ error: 'Invalid import: routines must be an array' });
  }
  for (const e of body.employees) {
    if (
      (e.allowedModelIds !== undefined && !Array.isArray(e.allowedModelIds)) ||
      (e.fallbackModelIds !== undefined && !Array.isArray(e.fallbackModelIds))
    ) {
      return reply.code(400).send({ error: `Invalid import: employee ${e.name} has malformed model lists` });
    }
  }
  // Routines whose employee is not in the import are dropped and named in
  // the response (#53), not a refusal: deleting an employee/department
  // keeps their (disabled) routines, so our own export must re-import.
  const droppedRoutines: string[] = [];
  const keptRoutines: OfficeState['routines'] = [];
  if (Array.isArray(body.routines)) {
    for (const r of body.routines) {
      if (!importedEmployeeIds.has(r.employeeId)) {
        droppedRoutines.push(r.name);
        continue;
      }
      if (!isValidCron(r.cron) || !cronHasNextRun(r.cron)) {
        return reply
          .code(400)
          .send({ error: `Invalid import: routine "${r.name}" has a schedule that never runs: ${r.cron}` });
      }
      keptRoutines.push(r);
    }
  }
  // Preserve locally configured endpoints/keys-env by model id; import never carries secrets.
  // Build the whole next org in locals first (#34): nothing is assigned
  // until every normalization has succeeded.
  const nextEmployees = body.employees.map((e) => {
    const defaultModelId = remapModelId(e.defaultModelId);
    const allowedModelIds = [
      ...new Set((e.allowedModelIds ?? []).map(remapModelId).filter((id) => effectiveModelIds.has(id))),
    ];
    if (!allowedModelIds.includes(defaultModelId)) allowedModelIds.push(defaultModelId);
    for (const id of (e.fallbackModelIds ?? []).map(remapModelId)) {
      if (effectiveModelIds.has(id) && !allowedModelIds.includes(id)) allowedModelIds.push(id);
    }
    // A backup must not plant a workspace outside this machine's
    // allowlist: it would silently fail every task, block later edits,
    // and go live unconfirmed if the allowlist is ever broadened.
    // Clear it (built-in workspace) and name the adjustment.
    let workspace = e.workspace;
    if (workspaceError(workspace)) {
      clean.adjustments.push(
        `employee "${e.name}" workspace "${workspace}" is not in this computer's allowed list, so it was cleared`,
      );
      workspace = '';
    } else if (workspace) {
      // Kept, but never silently: a colleague's backup can point an
      // employee at any folder inside the allowed list, and the first
      // task runs a tool-capable program there.
      clean.adjustments.push(`employee "${e.name}" will work in folder "${workspace}" from this backup`);
    }
    if (defaultModelId !== e.defaultModelId && e.modelName) {
      clean.adjustments.push(
        `employee "${e.name}" specific model "${e.modelName}" was dropped because their brain changed in this restore`,
      );
    }
    return {
      ...e,
      workspace,
      // The specific model belonged to the old brain (#58): a remapped
      // employee must not carry it onto a different service.
      modelName: defaultModelId === e.defaultModelId ? e.modelName : undefined,
      defaultModelId,
      status: 'idle' as const,
      currentTaskId: null,
      allowedModelIds,
      fallbackModelIds: [
        ...new Set((e.fallbackModelIds ?? []).map(remapModelId).filter((id) => effectiveModelIds.has(id))),
      ].filter((id) => id !== defaultModelId),
    };
  });
  const nextModels: ModelConfig[] = body.models
    .filter((m) => setupModelBacked || m.id !== SETUP_MODEL_ID)
    .map((m) => {
      // Local endpoint/key-env restore only for the same runtime: a
      // backup that reuses an id with a different adapter must not
      // inherit this machine's endpoint or key reference.
      const existing = existingModels.get(m.id);
      const sameRuntime = existing?.adapter === m.adapter;
      return {
        ...m,
        endpoint: sameRuntime ? (existing?.endpoint ?? '') : '',
        apiKeyEnv: sameRuntime ? existing?.apiKeyEnv : undefined,
      };
    });
  // A live legacy setup keeps its brain even if the import omitted it.
  if (setupModelBacked && !nextModels.some((m) => m.id === SETUP_MODEL_ID)) {
    nextModels.push(existingModels.get(SETUP_MODEL_ID)!);
  }
  let nextRoutines: OfficeState['routines'];
  if (Array.isArray(body.routines)) {
    nextRoutines = keptRoutines.map((r) => ({ ...r, lastRunMinute: null, lastRunAt: null }));
  } else {
    nextRoutines = store.state.routines.filter((r) => importedEmployeeIds.has(r.employeeId));
    for (const r of store.state.routines) {
      if (!importedEmployeeIds.has(r.employeeId)) droppedRoutines.push(r.name);
    }
  }
  // Connected services keep their brains even if the import dropped them,
  // and the exported default brain is honoured (#50). Without an exported
  // default, keep the current one only if it still exists. The default is
  // persisted to config too, or a restart would resurrect the old one.
  const scratch = { ...store.state, employees: nextEmployees, models: nextModels };
  restoreConnectedServiceBrains(scratch, config);
  const allModelIds = new Set(scratch.models.map((m) => m.id));
  let nextDefault = store.state.defaultModelId;
  let nextConfigDefault = config.defaultBrainModelId;
  if (body.defaultModelId !== undefined) {
    nextDefault = body.defaultModelId ? remapModelId(body.defaultModelId) : undefined;
    nextConfigDefault = nextDefault;
  } else {
    if (nextDefault === SETUP_MODEL_ID && setupModelTarget) nextDefault = setupModelTarget;
    if (nextConfigDefault === SETUP_MODEL_ID && setupModelTarget) nextConfigDefault = setupModelTarget;
    if (nextDefault && !allModelIds.has(nextDefault)) nextDefault = undefined;
    if (nextConfigDefault && !allModelIds.has(nextConfigDefault)) nextConfigDefault = undefined;
  }
  // Brains that cannot run on THIS machine (backup carried no key or
  // address, service never connected here) are named in the response
  // instead of silently exploding on the first task.
  const usedModelIds = new Set<string>([
    ...nextEmployees.map((e) => e.defaultModelId),
    ...(nextDefault ? [nextDefault] : []),
  ]);
  const deadBrains = scratch.models
    .filter((m) => usedModelIds.has(m.id) && m.adapter !== 'mock')
    .filter((m) => {
      const svc = SERVICES.find((s) => s.modelId === m.id && s.kind !== 'demo');
      if (svc) return !isServiceJoined(config, svc.id);
      return m.adapter === 'openai-compatible' && !(m.endpoint ?? '').trim() && !m.apiKeyEnv;
    })
    .map((m) => m.name);
  // Restoring a backup replaces the company; keep the current one on
  // disk first so picking the wrong file is recoverable (#75). This
  // always runs — even for an empty company — so the success answer
  // can always name the safety copy the restore dialog promised.
  let backupFile: string;
  try {
    const backupDir = join(config.dataDir, 'backups');
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    backupFile = `org-before-import-${new Date().toISOString().replace(/[:.]/g, '-')}.json`;
    writeFileSync(join(backupDir, backupFile), JSON.stringify(buildConfigExport(store.state), null, 2), {
      mode: 0o600,
    });
    pruneBackups(backupDir);
  } catch (err) {
    // The backup is the only way back from picking the wrong file;
    // if it cannot be written, do not replace the company and do
    // not pretend the safety net exists.
    return reply.code(500).send({
      error: `Restore not applied: the safety backup of your current company could not be saved (${err instanceof Error ? err.message : 'write failed'}). Free some disk space or fix the data folder, then try again.`,
    });
  }
  const previousConfigDefault = config.defaultBrainModelId;
  config.defaultBrainModelId = nextConfigDefault;
  try {
    writeServicesToConfigFile(config);
  } catch (err) {
    config.defaultBrainModelId = previousConfigDefault;
    return reply.code(500).send({
      error: `Import not applied: could not save the default brain (${err instanceof Error ? err.message : 'write failed'})`,
    });
  }
  if (typeof body.companyName === 'string' && body.companyName.trim()) {
    store.state.companyName = body.companyName.trim().slice(0, 200);
  }
  // Round 20: an import must not relax a confidential department by
  // stealth. If a department that is internal-only today comes back
  // open (or its people land in an open department), pin the mark on
  // surviving routines and existing tasks first — same rule as every
  // manual relax path (#95) — and name it in the adjustments.
  {
    const wasConfidential = new Set(
      store.state.departments.filter((d) => d.confidentialOnlyInternal).map((d) => d.id),
    );
    const nextDeptConfidential = new Map(body.departments.map((d) => [d.id, d.confidentialOnlyInternal]));
    const nextEmployeeDept = new Map(scratch.employees.map((e) => [e.id, e.departmentId]));
    const exposedEmployeeIds = new Set(
      store.state.employees
        .filter((e) => wasConfidential.has(e.departmentId))
        .filter((e) => {
          const nextDept = nextEmployeeDept.get(e.id);
          return nextDept !== undefined && !nextDeptConfidential.get(nextDept);
        })
        .map((e) => e.id),
    );
    const pinnedRoutines = pinRoutinesConfidential(
      nextRoutines.filter((r) => exposedEmployeeIds.has(r.employeeId)),
    );
    let pinnedTasks = 0;
    for (const task of store.state.tasks) {
      if (wasConfidential.has(task.departmentId) && !nextDeptConfidential.get(task.departmentId)) {
        if (!task.confidential) pinnedTasks += 1;
        task.confidential = true;
      }
    }
    if (pinnedRoutines.length || pinnedTasks) {
      clean.adjustments.push(
        `kept the confidential mark on ${pinnedRoutines.length} routine(s) and ${pinnedTasks} task(s) whose department is no longer internal-only in this backup`,
      );
    }
  }
  store.state.departments = body.departments;
  store.state.employees = scratch.employees;
  store.state.models = scratch.models;
  store.state.defaultModelId = nextDefault;
  if (importedTheme !== undefined) store.state.theme = importedTheme;
  if (importedPresets !== undefined) store.state.themePresets = importedPresets;
  store.state.routines = nextRoutines;
  store.audit(
    'config.imported',
    `Imported organization: ${body.departments.length} departments, ${body.employees.length} employees; previous company backed up to backups/${backupFile}` +
      (droppedRoutines.length
        ? `; routines dropped (employee not in import): ${droppedRoutines.join(', ')}`
        : '') +
      (setupModelTarget ? `; old "${SETUP_MODEL_ID}" brain remapped to "${setupModelTarget}"` : '') +
      (clean.demotedInternalModels.length
        ? `; internal mark not trusted from backup, removed for: ${clean.demotedInternalModels.join(', ')}`
        : '') +
      (clean.adjustments.length ? `; adjusted to fit limits: ${clean.adjustments.join('; ')}` : ''),
  );
  store.save();
  return {
    ok: true,
    droppedRoutines,
    remappedModels: setupModelTarget ? [{ from: SETUP_MODEL_ID, to: setupModelTarget }] : [],
    demotedInternalModels: clean.demotedInternalModels,
    adjustments: clean.adjustments,
    deadBrains,
    backupFile,
    // Name the safety copy in words too (#75), so the page can show
    // where the previous company went instead of a bare success.
    backupPath: join('backups', backupFile),
    message: `Restored. A copy of your previous company was saved first as backups/${backupFile} on this computer; restore that file to go back.`,
  };
});

app.patch('/api/models/:id', async (req, reply) => {
  const model = store.state.models.find((m) => m.id === (req.params as { id: string }).id);
  if (!model) return reply.code(404).send({ error: 'Model not found' });
  const parsed = parseBody(req.body, MODEL_SPEC, { partial: true, what: 'a model' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const body = parsed.value as Partial<ModelConfig>;
  // Validate the resulting entry before mutating: an internal model must
  // never be cleared back to an empty model name (CLI default fallback may
  // be external), and marking a model internal requires it to be configured.
  const next: ModelConfig = { ...model };
  for (const key of ['name', 'model', 'endpoint', 'apiKeyEnv'] as const) {
    if (body[key] !== undefined) {
      Object.assign(next, { [key]: key === 'apiKeyEnv' && body[key] === null ? undefined : body[key] });
    }
  }
  if (body.internal !== undefined) next.internal = body.internal;
  if (body.adapter !== undefined) next.adapter = body.adapter;
  const modelFlagError = modelNameError(String(next.model ?? ''));
  if (modelFlagError) return reply.code(400).send({ error: modelFlagError });
  // The one AQ_* value this entry may keep: its own service's sentinel
  // (or the legacy setup sentinel), unchanged or re-sent by the form.
  // Pointing it at a different AQ_* variable stays refused above.
  const ownService = SERVICES.find((svc) => svc.modelId === model.id);
  const allowedAqSentinel = ownService
    ? serviceKeySentinel(ownService.id)
    : model.id === SETUP_MODEL_ID
      ? SETUP_API_KEY_ENV
      : next.apiKeyEnv !== undefined &&
          next.apiKeyEnv === model.apiKeyEnv &&
          serviceIdFromSentinel(next.apiKeyEnv) !== null
        ? next.apiKeyEnv
        : null;
  const endpointError = modelEndpointError(next, allowedAqSentinel);
  if (endpointError) return reply.code(400).send({ error: endpointError });
  const clearingInternal = model.internal && next.internal && !String(next.model).trim();
  const markingInternal = body.internal === true && !model.internal;
  if (clearingInternal || markingInternal) {
    const configError = internalModelConfigError(next);
    if (configError) return reply.code(400).send({ error: configError });
  }
  // Endpoint/model name are local settings stored in data/ (gitignored), never in the repo.
  Object.assign(model, next);
  store.audit('model.updated', `Model "${model.name}" settings updated`);
  store.save();
  return model;
});

app.post('/api/models', async (req, reply) => {
  if (store.state.models.length >= MAX_MODELS) {
    return reply.code(400).send({ error: `This company already has the maximum of ${MAX_MODELS} brains.` });
  }
  const parsed = parseBody(req.body, MODEL_SPEC, { required: ['name', 'adapter'], what: 'a model' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const body = parsed.value as Partial<ModelConfig> & { name: string; adapter: ModelConfig['adapter'] };
  const model: ModelConfig = {
    id: newId('model'),
    name: body.name.trim(),
    adapter: body.adapter,
    model: body.model ?? '',
    internal: body.internal ?? false,
    endpoint: body.endpoint ?? '',
    apiKeyEnv: body.apiKeyEnv ?? undefined,
  };
  const modelFlagError = modelNameError(model.model);
  if (modelFlagError) return reply.code(400).send({ error: modelFlagError });
  const endpointError = modelEndpointError(model);
  if (endpointError) return reply.code(400).send({ error: endpointError });
  const configError = internalModelConfigError(model);
  if (configError) return reply.code(400).send({ error: configError });
  store.state.models.push(model);
  store.audit('model.created', `Model "${model.name}" added (${model.adapter})`);
  store.save();
  return model;
});

app.delete('/api/models/:id', async (req, reply) => {
  const id = (req.params as { id: string }).id;
  const model = store.state.models.find((m) => m.id === id);
  if (!model) return reply.code(404).send({ error: 'Model not found' });
  if (store.state.defaultModelId === id || config.defaultBrainModelId === id) {
    return reply.code(400).send({
      error: `"${model.name}" is the default brain for new employees; choose another default brain before deleting it.`,
    });
  }
  if (id === 'mock' && isDemoMode(config)) {
    return reply.code(400).send({
      error: `"${model.name}" is the demo brain while demo mode is on; turn demo off before deleting it.`,
    });
  }
  const service = SERVICES.find((svc) => svc.modelId === id && svc.kind !== 'demo');
  if (service && (config.services?.[service.id]?.connectedAt || id === 'setup-model')) {
    return reply.code(400).send({
      error: `"${model.name}" belongs to the connected ${service.name} service; remove that service on the AI service page instead of deleting its brain.`,
    });
  }
  if (id === 'setup-model' && config.setup && config.setup.provider !== 'demo') {
    return reply.code(400).send({
      error: `"${model.name}" belongs to your saved setup; remove it on the AI service page instead.`,
    });
  }
  const users = store.state.employees.filter((e) => e.defaultModelId === id);
  if (users.length > 0) {
    return reply.code(400).send({
      error: `"${model.name}" is the default AI brain for ${users.map((e) => e.name).join(', ')}; give them another one before deleting it.`,
    });
  }
  for (const e of store.state.employees) {
    e.allowedModelIds = e.allowedModelIds.filter((m) => m !== id);
    e.fallbackModelIds = e.fallbackModelIds.filter((m) => m !== id);
  }
  store.state.models = store.state.models.filter((m) => m.id !== id);
  store.audit('model.deleted', `Model "${model.name}" deleted`);
  store.save();
  return { ok: true };
});

function validateRoutine(body: Partial<Routine>): string | null {
  if (!body.name?.trim()) return 'Give the routine a name.';
  if (!body.employeeId || !store.state.employees.some((e) => e.id === body.employeeId)) {
    return 'Choose who runs this routine.';
  }
  if (!body.cron || !isValidCron(body.cron)) return 'That schedule is not valid.';
  if (!cronHasNextRun(body.cron)) {
    return 'That schedule never runs (check the day and month). Pick a date that exists.';
  }
  return null;
}

app.post('/api/routines', async (req, reply) => {
  if (store.state.routines.length >= MAX_ROUTINES) {
    return reply
      .code(400)
      .send({ error: `This company already has the maximum of ${MAX_ROUTINES} routines.` });
  }
  const parsed = parseBody(req.body, ROUTINE_SPEC, {
    required: ['name', 'employeeId', 'cron'],
    what: 'a routine',
  });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const body = parsed.value as Partial<Routine>;
  const error = validateRoutine(body);
  if (error) return reply.code(400).send({ error });
  const routine: Routine = {
    id: newId('routine'),
    name: body.name!.trim(),
    cron: body.cron!,
    employeeId: body.employeeId!,
    title: body.title?.trim() || body.name!.trim(),
    prompt: body.prompt ?? '',
    outward: body.outward ?? false,
    confidential: body.confidential ?? false,
    enabled: body.enabled ?? false,
    lastRunMinute: null,
    lastRunAt: null,
  };
  store.state.routines.push(routine);
  store.audit('routine.created', `Routine "${routine.name}" created`);
  store.save();
  return routine;
});

app.patch('/api/routines/:id', async (req, reply) => {
  const routine = store.state.routines.find((r) => r.id === (req.params as { id: string }).id);
  if (!routine) return reply.code(404).send({ error: 'Routine not found' });
  const parsed = parseBody(req.body, ROUTINE_SPEC, { partial: true, what: 'a routine' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  const body = parsed.value as Partial<Routine>;
  // Whitelisted fields only: a PATCH must not forge lastRunAt/lastRunMinute
  // or smuggle extra state in through a wholesale spread.
  const next = { ...routine, ...body, id: routine.id };
  const error = validateRoutine(next);
  if (error) return reply.code(400).send({ error });
  // #95: handing a routine from a confidential department's employee to
  // someone outside it pins the internal-only mark on the routine
  // itself, unless this same edit already sets confidential explicitly
  // true. (An explicit confidential:false in the same edit cannot strip
  // protection the department flag was providing.)
  if (next.employeeId !== routine.employeeId) {
    const deptOf = (employeeId: string) =>
      store.state.departments.find(
        (d) => d.id === store.state.employees.find((e) => e.id === employeeId)?.departmentId,
      );
    const from = deptOf(routine.employeeId);
    const to = deptOf(next.employeeId);
    if (from?.confidentialOnlyInternal && !to?.confidentialOnlyInternal) {
      next.confidential = true;
      if (!routine.confidential) {
        store.audit(
          'routine.kept_confidential',
          `"${routine.name}" stays internal-only: it moved from confidential department ${from.name} to an employee outside it, but this routine started under that rule`,
        );
      }
    }
  }
  Object.assign(routine, next);
  store.audit('routine.updated', `Routine "${routine.name}" updated`);
  store.save();
  return routine;
});

app.delete('/api/routines/:id', async (req, reply) => {
  const id = (req.params as { id: string }).id;
  const routine = store.state.routines.find((r) => r.id === id);
  if (!routine) return reply.code(404).send({ error: 'Routine not found' });
  store.state.routines = store.state.routines.filter((r) => r.id !== id);
  store.audit('routine.deleted', `Routine "${routine.name}" deleted`);
  store.save();
  return { ok: true };
});

app.post('/api/routines/:id/toggle', async (req, reply) => {
  const routine = store.state.routines.find((r) => r.id === (req.params as { id: string }).id);
  if (!routine) return reply.code(404).send({ error: 'Routine not found' });
  const parsed = parseBody(req.body ?? {}, TOGGLE_SPEC, { what: 'toggling a routine' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  // The client sends the target state, so a double-click or retry lands
  // on the same state instead of flipping twice. No field = flip (old
  // clients); already-there = no-op, no duplicate audit entry.
  const target = (parsed.value.enabled as boolean | undefined) ?? !routine.enabled;
  if (target === routine.enabled) return routine;
  if (target) {
    const error = validateRoutine(routine);
    if (error) return reply.code(400).send({ error: `Cannot turn on: ${error}` });
  }
  routine.enabled = target;
  store.audit('routine.toggled', `"${routine.name}" ${routine.enabled ? 'enabled' : 'disabled'}`);
  store.save();
  return routine;
});

app.post('/api/routines/:id/run', async (req, reply) => {
  const routine = store.state.routines.find((r) => r.id === (req.params as { id: string }).id);
  if (!routine) return reply.code(404).send({ error: 'Routine not found' });
  const parsed = parseBody(req.body ?? {}, EMPTY_ACTION_SPEC, { what: 'running a routine' });
  if ('error' in parsed) return reply.code(400).send({ error: parsed.error });
  // Same overlap guard the scheduler applies: a manual Run now must not
  // stack a second (quota-spending, possibly outward) run on top of one
  // still queued/running/waiting for approval.
  if (store.state.tasks.some((t) => t.routineId === routine.id && isActiveTask(t))) {
    return reply.code(409).send({
      error: `"${routine.name}" is already in progress. Wait for its current task to finish before running it again.`,
    });
  }
  try {
    const task = createTask(store, config, {
      title: routine.title,
      prompt: routine.prompt,
      employeeId: routine.employeeId,
      outward: routine.outward,
      confidential: routine.confidential,
      source: 'routine',
      routineId: routine.id,
    });
    // Only after the task exists: a failed run must not read as "last run".
    routine.lastRunAt = new Date().toISOString();
    routine.missedCount = 0;
    routine.lastMissedAt = null;
    routine.skippedCount = 0;
    routine.lastSkippedAt = null;
    routine.lastSkipReason = null;
    routine.lastSkipError = null;
    store.save();
    return task;
  } catch (err) {
    return reply.code(400).send({ error: String(err instanceof Error ? err.message : err) });
  }
});

// Serve the built frontend in production (npm run build first).
const root = findAppRoot(dirname(fileURLToPath(import.meta.url)));
const distDir = join(root, 'dist');
if (existsSync(distDir)) {
  await app.register(fastifyStatic, {
    root: distDir,
    // Build-time .br/.gz siblings (scripts/precompress.mjs): first
    // paint was ~486 KB raw vs ~147 KB gzipped. Falls back to the
    // plain file when no sibling matches Accept-Encoding, so a dist
    // built without the precompress step still serves fine.
    preCompressed: true,
    // send's own cache-control (public, max-age=0) is applied after
    // setHeaders and silently overrode the immutable header below;
    // turning it off lets setHeaders be the one source of truth.
    cacheControl: false,
    // Never serve dotfiles from dist/ (a stray .env or symlink target
    // must not become a download).
    dotfiles: 'deny',
    // Vite asset filenames carry a content hash, so they can be
    // cached forever; index.html (sendFile below) must not be.
    setHeaders: (res, path) => {
      // The same URL answers raw, gzip, or brotli depending on the
      // request; caches must key on that (path here is the sibling
      // actually served, e.g. index-abc.js.gz — still under /assets/).
      res.setHeader('vary', 'Accept-Encoding');
      if (path.includes('/assets/')) {
        res.setHeader('cache-control', 'public, max-age=31536000, immutable');
      } else {
        res.setHeader('cache-control', 'no-cache');
      }
    },
  });
  app.setNotFoundHandler(async (req, reply) => {
    if (isApiPath(req.url)) return reply.code(404).send({ error: 'not found' });
    // A missing file (above all a lazy JS chunk from the previous build,
    // requested by a tab opened before an update) must 404 as itself.
    // Answering with index.html made the browser report a MIME error
    // and left a blank page; a real 404 lets the preload-error handler
    // in main.tsx reload into the new build.
    const path = decodedPathname(req.url) ?? '';
    if (path.startsWith('/assets/') || /\.[a-z0-9]+$/i.test(path)) {
      return reply.code(404).send({ error: 'not found' });
    }
    return reply.sendFile('index.html');
  });
}

const schedulerTimer = startScheduler(store, config);
quarterdHost.start();
await app.listen({ host: '127.0.0.1', port: config.port });
console.log(
  config.token
    ? `Agent Quarter running at http://127.0.0.1:${config.port}/?token=${encodeURIComponent(config.token)}`
    : `Agent Quarter running at http://127.0.0.1:${config.port} (AQ_NO_TOKEN=1: local API is unauthenticated)`,
);

// Graceful shutdown (#78): mark stopping FIRST, park every queued
// task, and stop the scheduler — all synchronously, before any await
// — so the dispatch pump cannot start the next waiting task (or a
// routine fire a new one) in the moment a stopped task ends. Then
// stop agent CLIs so no execute-phase child outlives the server and
// acts after the boss thinks everything stopped, and close HTTP/WS.
// A second signal forces exit.
let shuttingDown = false;
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, () => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    config.stopping = true;
    store.stopping = true;
    clearInterval(schedulerTimer);
    quarterdHost.stop();
    const parked = parkQueuedTasksForShutdown(store.state);
    if (parked > 0) {
      store.save();
      console.log(`Parked ${parked} waiting task(s); none will start while stopping.`);
    }
    // Wait for the CLIs to actually die (bounded inside
    // killProcessTree) before exiting: exiting first kills the
    // SIGKILL escalation timer and orphans a SIGTERM-ignoring
    // execute CLI, which then acts after the server is gone. The
    // hard cap only fires if something below wedges.
    setTimeout(() => process.exit(0), 15_000).unref();
    void (async () => {
      // Kill in rounds: a running task whose program was just stopped
      // may try its fallback model before it notices, spawning a new
      // CLI after the first snapshot. Keep stopping children until a
      // round after a short pause finds none (bounded, so a program
      // that ignores SIGTERM still gets its SIGKILL escalation).
      let stopped = 0;
      const deadline = Date.now() + 12_000;
      for (;;) {
        const round = await killAllCliChildren();
        stopped += round;
        if (Date.now() > deadline) break;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
        if (round === 0) {
          // One quiet round after the pause: nothing new spawned.
          const confirm = await killAllCliChildren();
          stopped += confirm;
          if (confirm === 0) break;
        }
      }
      if (stopped > 0) console.log(`Stopped ${stopped} running agent task(s).`);
      // Closing can wait on an open request/WebSocket; bound it so
      // shutdown still finishes promptly once programs are stopped.
      await Promise.race([
        app.close().catch(() => undefined),
        new Promise((resolvePromise) => setTimeout(resolvePromise, 3000)),
      ]);
      process.exit(0);
    })();
  });
}
