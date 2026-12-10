import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { access, mkdtemp } from 'node:fs/promises';
import { connect } from 'node:net';
import { cpus } from 'node:os';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';

const { values: args } = parseArgs({ options: {
  baseline: { type: 'string' },
  candidate: { type: 'string' },
  'database-container': { type: 'string' },
  output: { type: 'string', default: '.' },
  rounds: { type: 'string', default: '5' },
  python: { type: 'string', default: 'python' },
  'crash-only': { type: 'boolean', default: false },
} });
assert.ok(args.baseline && args['database-container'],
  'Required options: --baseline BOOT_JAR --database-container LOCAL_POSTGRES');
assert.match(args['database-container'], /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/);
const rounds = Number(args.rounds);
assert.ok(Number.isInteger(rounds) && rounds >= 1, 'Use a positive integer for --rounds');

const artifacts = [{ label: 'baseline', jar: resolve(args.baseline) }];
if (args.candidate) artifacts.push({ label: 'candidate', jar: resolve(args.candidate) });
await Promise.all(artifacts.map(({ jar }) => access(jar)));
const runDirectory = await mkdtemp(resolve(args.output, 'recipient-isolation-'));
const receiverScript = fileURLToPath(new URL('./webhook-receiver.py', import.meta.url));
const api = 'http://127.0.0.1:18220';
const receivers = { A: 18221, B: 18222 };
const slowMs = 400;
const aEvents = 12;
const bEvents = 6;
const firstBMs = 1250;
const bIntervalMs = 100;
const pollMs = 1000;
const responses = new Map();
const children = new Set();
const run = promisify(execFile);
const { stdout: postgresPort } = await run('docker', ['port', args['database-container'], '5432/tcp']);
assert.equal(postgresPort.trim(), '127.0.0.1:15432', 'Pass the local PostgreSQL test container bound to 127.0.0.1:15432');

function verifyUnusedPort(port) {
  return new Promise((resolvePort, reject) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => {
      socket.destroy();
      reject(new Error(`The local experiment port ${port} is already in use`));
    });
    socket.once('error', error => {
      if (error.code === 'ECONNREFUSED') resolvePort();
      else reject(error);
    });
  });
}

async function request(url, method = 'GET', expectedStatus = 200, data, headers = {}) {
  const response = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: data === undefined ? undefined : JSON.stringify(data),
    signal: AbortSignal.timeout(5000),
  });
  assert.equal(response.status, expectedStatus, `${method} ${url}: ${response.status}`);
  return response.json();
}

function launch(executable, launchArgs, logName, env, readyPattern, onLine = () => {}) {
  const child = spawn(executable, launchArgs, {
    env: { ...process.env, ...env },
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const service = { child, ready: false, error: null };
  children.add(child);
  const log = createWriteStream(resolve(runDirectory, `${logName}.log`));
  child.stdout.on('data', chunk => log.write(chunk));
  child.stderr.on('data', chunk => log.write(chunk));
  createInterface({ input: child.stdout }).on('line', line => {
    if (readyPattern.test(line)) service.ready = true;
    onLine(line);
  });
  child.once('error', error => { service.error = error; });
  child.once('close', () => {
    children.delete(child);
    log.end();
  });
  return service;
}

async function stop(child, signal = 'SIGTERM') {
  if (!children.has(child)) return;
  const closed = once(child, 'close');
  child.kill(signal);
  await closed;
}

async function waitFor(check, label, timeoutMs = 30_000, service) {
  const until = performance.now() + timeoutMs;
  let latestError;
  while (performance.now() < until) {
    if (service?.error) throw new Error(`${label} could not start`, { cause: service.error });
    if (service && !children.has(service.child)) throw new Error(`${label} exited before becoming ready`);
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      latestError = error;
    }
    await delay(25);
  }
  throw new Error(`${label} timed out`, { cause: latestError });
}

function receive(recipient, line) {
  if (!line.startsWith('{')) return;
  const record = JSON.parse(line);
  const key = record.payload.orderId;
  const previous = responses.get(key) ?? [];
  previous.push({ ...record, recipient });
  responses.set(key, previous);
}

async function claimCount() {
  const metric = await request(`${api}/actuator/metrics/hookrelay.delivery.claim?tag=outcome:succeeded`);
  return metric.measurements.find(({ statistic }) => statistic === 'COUNT')?.value ?? 0;
}

async function database(query) {
  const { stdout } = await run('docker', [
    'exec', args['database-container'], 'psql', '-X', '-v', 'ON_ERROR_STOP=1',
    '-U', 'hook_relay', '-d', 'hook_relay', '-Atc', query,
  ], { timeout: 10000 });
  return stdout.trim();
}

function emit(record) {
  console.log(JSON.stringify(record));
}

function p95(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

async function trial(artifact, round, condition) {
  const runId = randomUUID();
  const types = { A: `isolation.a.${runId}`, B: `isolation.b.${runId}` };
  const accepted = [];
  for (const [recipient, port] of Object.entries(receivers)) {
    const path = recipient === 'A' && condition === 'slow' ? '/webhooks/delay' : '/webhooks';
    await request(`${api}/api/v1/subscriptions`, 'POST', 201, {
      name: `isolation-${recipient}-${runId}`,
      endpointUrl: `http://127.0.0.1:${port}${path}`,
      eventTypes: [types[recipient]],
    });
  }

  async function enqueue(recipient, number, submittedAtMs) {
    const orderId = `${runId}-${recipient}-${number}`;
    const response = await request(`${api}/api/v1/events/${types[recipient]}`, 'POST', 202, {
      orderId,
    }, { 'Idempotency-Key': orderId });
    assert.equal(response.deliveryCount, 1);
    assert.equal(response.replayed, false);
    accepted.push({ recipient, orderId, submittedAtMs, ...response });
  }

  const count = await claimCount();
  const claimsBefore = await waitFor(async () => {
    const current = await claimCount();
    return current > count ? current : null;
  }, 'idle worker poll');
  const started = performance.now();
  for (let index = 0; index < aEvents; index += 1) {
    await enqueue('A', index, Math.round(performance.now() - started));
  }
  assert.ok(performance.now() - started < pollMs * 0.8, 'Could not enqueue the A backlog before the poll');
  for (let index = 0; index < bEvents; index += 1) {
    await delay(Math.max(0, started + firstBMs + index * bIntervalMs - performance.now()));
    await enqueue('B', index, Math.round(performance.now() - started));
  }

  await waitFor(() => accepted.every(event => responses.has(event.orderId)), 'all receiver arrivals');
  const ids = accepted.map(({ eventId }) => {
    assert.match(eventId, /^[a-f\d-]{36}$/);
    return `'${eventId}'`;
  }).join(', ');
  const summarySql = `
    SELECT count(*),
           count(*) FILTER (WHERE d.status = 'SUCCEEDED' AND d.attempt_count = 1),
           count(a.id) FILTER (WHERE a.attempt_number = 1 AND a.outcome = 'SUCCEEDED')
    FROM webhook_deliveries d
    LEFT JOIN webhook_delivery_attempts a ON a.delivery_id = d.id
    WHERE d.event_id IN (${ids})`;
  await waitFor(async () => await database(summarySql) === '18|18|18', 'all 18 successful DB results');
  const claimQueries = (await claimCount()) - claimsBefore;
  const samples = accepted.map(({ orderId, acceptedAt, recipient, submittedAtMs }) => {
    const attempts = responses.get(orderId);
    assert.equal(attempts.length, 1);
    const [first] = attempts;
    assert.equal(first.recipient, recipient);
    assert.equal(first.responseStatus, 204);
    if (recipient === 'A' && condition === 'slow') assert.equal(first.delayMillis, slowMs);
    const firstAttemptWaitMs = first.receivedAtEpochMillis - Date.parse(acceptedAt);
    assert.ok(firstAttemptWaitMs >= 0);
    return {
      orderId, recipient, submittedAtMs, acceptedAt, receivedAtEpochMillis: first.receivedAtEpochMillis,
      firstAttemptWaitMs, deliveryId: first.deliveryId,
    };
  });

  const aWaits = samples.filter(sample => sample.recipient === 'A').map(sample => sample.firstAttemptWaitMs);
  const bWaits = samples.filter(sample => sample.recipient === 'B').map(sample => sample.firstAttemptWaitMs);
  emit({
    artifact: artifact.label, round, condition,
    aCompleted: aWaits.length, bCompleted: bWaits.length,
    aP95Ms: p95(aWaits), bP95Ms: p95(bWaits),
    claimQueries, errors: 0, samples,
  });
}

function startApp(artifact, block) {
  return launch('java', [
    '-Xms128m', '-Xmx512m', '-XX:ActiveProcessorCount=2', '-jar', artifact.jar,
    '--server.address=127.0.0.1', '--server.port=18220',
  ], `${artifact.label}-${block}`, {
    DB_URL: 'jdbc:postgresql://127.0.0.1:15432/hook_relay',
    DB_USERNAME: 'hook_relay', DB_PASSWORD: 'hook_relay',
    HOOK_RELAY_SECURITY_OPERATOR_TOKEN: 'local-demo-isolation-operator-token',
    HOOK_RELAY_SECURITY_ALLOWED_SCHEMES: 'http,https',
    HOOK_RELAY_SECURITY_ALLOW_NON_PUBLIC_TARGETS: 'true',
    HOOK_RELAY_WORKER_ENABLED: 'true',
    HOOK_RELAY_WORKER_BATCH_SIZE: '20',
    HOOK_RELAY_WORKER_LEASE_SECONDS: '30',
    HOOK_RELAY_WORKER_REQUEST_TIMEOUT_SECONDS: '5',
    HOOK_RELAY_WORKER_POLL_INTERVAL_MILLIS: String(pollMs),
  }, /Started HookRelayApplicationKt in /);
}

function waitForApp(app, label) {
  return waitFor(async () => app.ready && (await request(`${api}/actuator/health`)).status === 'UP',
    label, 60_000, app);
}

async function runBlock(artifact, block, trials) {
  const app = startApp(artifact, block);
  try {
    await waitForApp(app, 'application startup');
    assert.equal(await database("SELECT count(*) FROM webhook_deliveries WHERE status IN ('PENDING','PROCESSING','RETRY_WAIT')"), '0');
    await trial(artifact, 0, 'fast');
    for (const { round, conditions } of trials) {
      for (const condition of conditions) await trial(artifact, round, condition);
    }
  } finally {
    await stop(app.child);
  }
}

async function verifyCrashRecovery(artifact) {
  let app = startApp(artifact, 'crash');
  try {
    await waitForApp(app, 'application startup');
    const orderId = randomUUID();
    const eventType = `isolation.crash.${orderId}`;
    await request(`${api}/api/v1/subscriptions`, 'POST', 201, {
      name: `isolation-crash-${orderId}`,
      endpointUrl: `http://127.0.0.1:${receivers.A}/webhooks/hold-once`,
      eventTypes: [eventType],
    });
    const accepted = await request(`${api}/api/v1/events/${eventType}`, 'POST', 202, {
      orderId,
    }, { 'Idempotency-Key': orderId });
    assert.equal(accepted.deliveryCount, 1);
    const held = await waitFor(() => responses.get(orderId)?.[0], 'first receiver arrival');
    assert.equal(held.responseStatus, 'HELD');
    assert.match(held.deliveryId, /^[a-f\d-]{36}$/);
    const stateSql = `
      SELECT concat_ws('|', d.status, d.attempt_count, count(a.id),
          coalesce(extract(epoch FROM d.lease_until)::text, ''),
          coalesce(extract(epoch FROM min(a.started_at))::text, ''))
      FROM webhook_deliveries d
      LEFT JOIN webhook_delivery_attempts a ON a.delivery_id = d.id
      WHERE d.id = '${held.deliveryId}'
      GROUP BY d.id`;
    const processing = await database(stateSql);
    const [state, attempts, stored, deadline] = processing.split('|');
    assert.deepEqual([state, attempts, stored], ['PROCESSING', '0', '0']);
    assert.ok(Number(deadline) * 1000 > Date.now());
    await stop(app.child, 'SIGKILL');
    assert.equal(await database(stateSql), processing);

    app = startApp(artifact, 'restarted');
    await waitForApp(app, 'application restart');
    const recovered = await waitFor(async () => {
      const current = await database(stateSql);
      return current.startsWith('SUCCEEDED|') ? current : null;
    }, 'lease recovery', 45_000);
    const [finalState, completed, recorded, , started] = recovered.split('|');
    assert.deepEqual([finalState, completed, recorded], ['SUCCEEDED', '1', '1']);
    assert.ok(Number(started) >= Number(deadline));
    const delivered = responses.get(orderId);
    assert.deepEqual(delivered.map(attempt => [attempt.deliveryId, attempt.responseStatus]), [
      [held.deliveryId, 'HELD'], [held.deliveryId, 204],
    ]);
    emit({ test: 'crash recovery', artifact: artifact.label, deliveryId: held.deliveryId, before: 'PROCESSING|0|0',
      after: 'SUCCEEDED|1|1', receiverAttempts: delivered.length, reclaimedAfterLeaseExpiry: true });
  } finally {
    await stop(app.child);
  }
}

emit({
  runDirectory, mode: args['crash-only'] ? 'crash' : 'measurement',
  workers: 1, outboundConcurrency: 1, batchSize: 20, pollMs, slowMs,
  aEvents, bEvents, firstBMs, bIntervalMs, rounds, warmupRound: 0, hostLogicalCpus: cpus().length,
});
try {
  await Promise.all([18220, ...Object.values(receivers)].map(verifyUnusedPort));
  for (const [recipient, port] of Object.entries(receivers)) {
    const service = launch(args.python, ['-u', receiverScript], `receiver-${recipient}`, {
      WEBHOOK_LISTEN_HOST: '127.0.0.1', WEBHOOK_LISTEN_PORT: String(port), WEBHOOK_DELAY_MILLIS: String(slowMs),
    }, new RegExp(`^webhook receiver listening on ${port}$`), line => receive(recipient, line));
    await waitFor(() => service.ready && request(`http://127.0.0.1:${port}/health`),
      `receiver ${recipient} startup`, 30_000, service);
  }
  const trialSchedule = Array.from({ length: rounds }, (_, index) => ({
    round: index + 1,
    conditions: index % 2 === 0 ? ['fast', 'slow'] : ['slow', 'fast'],
  }));
  if (args['crash-only']) {
    await verifyCrashRecovery(artifacts.at(-1));
  } else if (artifacts.length === 1) {
    await runBlock(artifacts[0], 1, trialSchedule);
  } else {
    for (const scheduled of trialSchedule) {
      const order = scheduled.round % 2 === 1 ? artifacts : [...artifacts].reverse();
      for (const artifact of order) await runBlock(artifact, scheduled.round, [scheduled]);
    }
  }
} finally {
  for (const child of children) await stop(child);
}
