'use strict';

const { canonicalJson } = require('../utils/jsonEqual');

/**
 * Per-session sequencer (Problem Statement §6, §6.2, §8.4).
 *
 * - Events are processed strictly in seq order, one at a time per session
 *   (this also serialises rush-hour bursts on the same account).
 * - An event ahead of its turn is buffered with its `arrivedAt` timestamp; its HTTP
 *   response is held until it is processed.
 * - Each missing gap is waited on for `gap_timeout_ms` measured from the earliest
 *   already-arrived buffered event after that gap, so even multiple dropped events in
 *   a simultaneous burst finish within ~gap_timeout_ms (well inside the 8s HTTP limit).
 * - A seq already answered: same payload -> the stored response (even if rules changed since);
 *   different payload -> 409 PAYLOAD_MISMATCH.
 * - A seq the night already moved past without it -> 409 STALE_SEQ.
 * - Invalid (400) events never reach the sequencer, so they never take a turn.
 */

const mismatch = () => ({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
const stale = () => ({ status: 409, body: { error: 'STALE_SEQ' } });

function clearGapTimer(session) {
  if (session.gapTimer) {
    clearTimeout(session.gapTimer);
    session.gapTimer = null;
  }
}

function scheduleGapTimer(session) {
  clearGapTimer(session);
  if (session.draining || session.pendingBuffer.size === 0) {
    return;
  }

  let earliestArrivedAt = Infinity;
  for (const entry of session.pendingBuffer.values()) {
    if (entry.arrivedAt < earliestArrivedAt) {
      earliestArrivedAt = entry.arrivedAt;
    }
  }

  const deadline = earliestArrivedAt + session.config.gap_timeout_ms;
  const delayMs = Math.max(0, deadline - Date.now());

  const timer = setTimeout(() => {
    session.gapTimer = null;
    if (session.draining || session.pendingBuffer.size === 0) {
      return;
    }
    // Give up every missing seq below the lowest buffered one whose gap deadline has passed.
    let minSeq = Infinity;
    for (const s of session.pendingBuffer.keys()) {
      if (s < minSeq) minSeq = s;
    }
    if (minSeq > session.nextSeq) {
      session.nextSeq = minSeq;
    }
    drain(session);
  }, delayMs);

  if (typeof timer.unref === 'function') timer.unref();
  session.gapTimer = timer;
}

async function drain(session) {
  if (session.draining) return;
  session.draining = true;

  try {
    while (session.pendingBuffer.has(session.nextSeq)) {
      clearGapTimer(session);
      const seq = session.nextSeq;
      const entry = session.pendingBuffer.get(seq);

      let result;
      try {
        result = await session.seqHandler(session, entry.event);
      } catch (_err) {
        result = { status: 500, body: { error: 'INTERNAL_ERROR' } };
      }

      session.processedBySeq.set(seq, {
        canonical: entry.canonical,
        status: result.status,
        body: result.body,
      });
      // Remove only after processing so duplicates arriving mid-processing join the waiters.
      session.pendingBuffer.delete(seq);
      session.nextSeq = seq + 1;
      for (const resolve of entry.waiters) {
        resolve(result);
      }
    }
  } finally {
    session.draining = false;
  }

  if (session.pendingBuffer.size > 0) {
    scheduleGapTimer(session);
  } else {
    clearGapTimer(session);
  }
}

/**
 * Submits a valid event to its session's sequencer.
 * Resolves to { status, body } once the event has been processed (or rejected with a 409).
 */
function submit(session, event, handler) {
  session.seqHandler = handler;
  session.updatedAt = Date.now();
  const seq = event.seq;
  const { received_at: _ignoredReceivedAt, ...payloadWithoutReceivedAt } = event;
  const canonical = canonicalJson(payloadWithoutReceivedAt);

  const done = session.processedBySeq.get(seq);
  if (done) {
    if (done.canonical !== canonical) return Promise.resolve(mismatch());
    return Promise.resolve({ status: done.status, body: done.body });
  }

  const pending = session.pendingBuffer.get(seq);
  if (pending) {
    if (pending.canonical !== canonical) return Promise.resolve(mismatch());
    return new Promise((resolve) => pending.waiters.push(resolve));
  }

  if (seq < session.nextSeq) {
    return Promise.resolve(stale());
  }

  return new Promise((resolve) => {
    session.pendingBuffer.set(seq, {
      event,
      canonical,
      arrivedAt: Date.now(),
      waiters: [resolve],
    });
    drain(session);
  });
}

module.exports = { submit };
