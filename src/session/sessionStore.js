'use strict';

class SessionStore {
  constructor() {
    /** @type {Map<string, object>} */
    this.sessions = new Map();
  }

  has(sessionId) {
    return this.sessions.has(sessionId);
  }

  get(sessionId) {
    return this.sessions.get(sessionId) || null;
  }

  create(sessionId, config, compiledRuleset = null) {
    this.pruneStaleSessions();
    const accounts = new Map();
    for (const acc of config.accounts) {
      accounts.set(acc.account_id, {
        account_id: acc.account_id,
        customer_id: acc.customer_id,
        balance: Math.abs(acc.balance) > Number.MAX_SAFE_INTEGER ? BigInt(acc.balance) : acc.balance,
        frozen: false,
      });
    }

    const session = {
      session_id: sessionId,
      config: {
        night_start: config.night_start,
        night_end: config.night_end,
        hold_capacity_per_hour: config.hold_capacity_per_hour,
        gap_timeout_ms: config.gap_timeout_ms,
      },
      accounts,
      liveRuleset: compiledRuleset || {
        version: config.rules.version,
        default: { ...config.rules.default },
        rules: [],
      },
      // Processed non-duplicate valid events in seq order
      history: [],
      // Map<seq, event> of every processed event (for ANALYST_VERDICT lookups)
      eventsBySeq: new Map(),
      // Map<seq, { payload, status, body, event }>
      processedBySeq: new Map(),
      // Map<seq, { seq, account_id, amount, type, rail, counterparty_account_id, open }>
      holdsBySeq: new Map(),
      // Map<dhakaHourKey (YYYY-MM-DDTHH), number>
      holdsUsedPerHour: new Map(),
      // Set<counterparty.account_id>
      confirmedFraudPayees: new Set(),
      // Sequencer fields
      nextSeq: 1,
      // Map<seq, { event, canonical, waiters }>
      pendingBuffer: new Map(),
      gapTimer: null,
      draining: false,
      seqHandler: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    this.sessions.set(sessionId, session);
    return session;
  }

  pruneStaleSessions(maxIdleMs = 2 * 60 * 60 * 1000) {
    const cutoff = Date.now() - maxIdleMs;
    for (const [id, session] of this.sessions.entries()) {
      if (session.updatedAt < cutoff && session.pendingBuffer.size === 0) {
        if (session.gapTimer) {
          clearTimeout(session.gapTimer);
          session.gapTimer = null;
        }
        this.sessions.delete(id);
      }
    }
  }

  clear() {
    for (const session of this.sessions.values()) {
      if (session.gapTimer) {
        clearTimeout(session.gapTimer);
        session.gapTimer = null;
      }
    }
    this.sessions.clear();
  }
}

const defaultSessionStore = new SessionStore();

module.exports = {
  SessionStore,
  sessionStore: defaultSessionStore,
};
