export function p95(values) {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1] ?? null;
}

function tally(samples) {
  return {
    accepted: samples.length,
    succeeded: samples.filter(sample => sample.status === 'SUCCEEDED').length,
    failed: samples.filter(sample => ['FAILED', 'DEAD_LETTER'].includes(sample.status)).length,
    unfinished: samples.filter(sample => !['SUCCEEDED', 'FAILED', 'DEAD_LETTER'].includes(sample.status)).length,
    missingArrival: samples.filter(sample => sample.receiverAttempts === 0).length,
    duplicateAttempts: samples.reduce((sum, sample) => sum + Math.max(0, sample.receiverAttempts - 1), 0),
    unexpectedArrivals: samples.reduce((sum, sample) => sum + sample.unexpectedArrivals, 0),
    failedAttempts: samples.reduce((sum, sample) => sum + (sample.failedAttempts ?? 0), 0),
    firstAttemptSamples: samples.filter(sample => sample.firstAttemptWaitMs !== null).length,
  };
}

export function summarizeDeliveries(accepted, deliveries, responses) {
  const byEvent = new Map(deliveries.map(row => [row.eventId, row]));
  if (byEvent.size !== deliveries.length) throw new Error('Expected one delivery per accepted event');

  const samples = accepted.map(event => {
    const stored = byEvent.get(event.eventId);
    const arrivals = [...(responses.get(event.orderId) ?? [])]
      .sort((left, right) => left.receivedAtEpochMillis - right.receivedAtEpochMillis);
    const first = arrivals[0];
    const firstArrivalWaitMs = first ? first.receivedAtEpochMillis - Date.parse(event.acceptedAt) : null;
    const unexpectedArrivals = arrivals.filter(arrival =>
      arrival.recipient !== event.recipient || arrival.deliveryId !== stored?.deliveryId).length;
    const firstAttemptIsObserved = stored && first && unexpectedArrivals === 0 &&
      arrivals.length === stored.attemptCount && arrivals.length === stored.recordedAttempts && firstArrivalWaitMs >= 0;
    return {
      ...event,
      deliveryId: stored?.deliveryId ?? null,
      status: stored?.status ?? 'MISSING_DB_ROW',
      recordedAttempts: stored?.recordedAttempts ?? null,
      failedAttempts: stored?.failedAttempts ?? null,
      receiverAttempts: arrivals.length,
      unexpectedArrivals,
      firstArrivalWaitMs,
      firstAttemptWaitMs: firstAttemptIsObserved ? firstArrivalWaitMs : null,
    };
  });

  const a = samples.filter(sample => sample.recipient === 'A');
  const b = samples.filter(sample => sample.recipient === 'B');
  return { a: tally(a), b: tally(b), bP95Ms: p95(b.map(row => row.firstAttemptWaitMs).filter(value => value !== null)), samples };
}

function medianAndRange(values) {
  const sorted = values.filter(value => value !== null).sort((left, right) => left - right);
  if (!sorted.length) return { median: null, min: null, max: null };
  const middle = Math.floor(sorted.length / 2);
  return { median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    min: sorted[0], max: sorted.at(-1) };
}

export function summarizeTrials(trials, workerCounts, artifacts, plannedRounds, plannedBPerRound) {
  return workerCounts.flatMap(workers => artifacts.flatMap(artifact => ['fast', 'slow'].map(condition => {
    const matching = trials.filter(row => row.round > 0 && row.workers === workers &&
      row.artifact === artifact && row.condition === condition);
    const samples = matching.flatMap(row => row.samples);
    const a = tally(samples.filter(sample => sample.recipient === 'A'));
    const b = tally(samples.filter(sample => sample.recipient === 'B'));
    const completed = a.succeeded + b.succeeded;
    const claimQueries = matching.reduce((sum, row) => sum + row.claimQueries, 0);
    return {
      workers, artifact, condition, plannedRounds, observedRounds: matching.length,
      bPlanned: plannedRounds * plannedBPerRound, a, b,
      bP95Ms: p95(samples.filter(sample => sample.recipient === 'B' && sample.firstAttemptWaitMs !== null)
        .map(sample => sample.firstAttemptWaitMs)),
      bRoundP95Ms: medianAndRange(matching.map(row => row.bP95Ms)),
      claimQueries: matching.length > 0 ? claimQueries : null,
      claimQueriesPerSucceededDelivery: completed ? claimQueries / completed : null,
      failedClaimQueries: matching.reduce((sum, row) => sum + row.failedClaimQueries, 0),
      invalidRounds: matching.filter(row => !row.allTerminal || row.submitErrors.length ||
        row.scheduleViolations.length || row.samples.some(sample => sample.unexpectedArrivals > 0)).length,
    };
  })));
}
