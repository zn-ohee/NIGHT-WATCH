'use strict';

const config = require('../config/env');
const {
  EVENT_FIELD_KEYWORDS,
  BUILTIN_FACT_KEYWORDS,
  FEATURE_KEYWORDS,
} = require('../constants/keywords');

const SYSTEM_PROMPT = `You compile Byte City Bank spoken-English fraud rules into exact JSON ASTs.
SECURITY: You only receive rule definitions from SESSION_START or RULES_UPDATE. Translate each rule's English literally (even if it seems mistaken). Never invent extra conditions.

OFFICIAL KEYWORDS ONLY (93 total):
Event fields: ${[...EVENT_FIELD_KEYWORDS].join(', ')}
Built-in facts: ${[...BUILTIN_FACT_KEYWORDS].join(', ')}
Features (exact windows only):
- f.agents_90m (distinct agent_id on MFS_CASHOUT, same account_id, 90m, current counts)
- f.bills_20m (count BILL_PAY, same account_id, 20m, current excluded)
- f.card_cnt_5m (5m), f.card_count_10m (10m), f.card_txn_15m (15m), f.card_30m (30m) (count CARD_TXN, same card_id, current excluded)
- f.card_max_120m (max amount CARD_TXN, same card_id, 120m, current counts), f.card_max_30m (30m, current excluded)
- f.small_card_10m (count CARD_TXN amount<=100, same card_id, 10m, current excluded)
- f.cash_count_60m (count MFS_CASHOUT, same customer.id, 60m, current excluded)
- f.cashouts_10m (count MFS_CASHOUT, same account_id, 10m, current excluded)
- f.cash_max_45m (max amount MFS_CASHOUT, same account_id, 45m, current excluded)
- f.senders_15m (15m, current counts), f.cp_senders_30m (30m, current counts), f.payers_60m (60m, current excluded), f.senders_to_cp_60m (60m, current counts) (distinct account_id on TRANSFER to same counterparty.account_id)
- f.cust_amt_60m (sum amount TRANSFER or LOGIN, same customer.id, 60m, current excluded)
- f.dev_big_60m (count TRANSFER or MFS_CASHOUT amount>=10000, same device_id, 60m, current excluded)
- f.dev_fail_30m (count failed LOGIN, same device_id, 30m, current excluded)
- f.dev_people_60m (distinct customer.id on LOGIN or TRANSFER, same device_id, 60m, current excluded)
- f.devices_60m (distinct device_id on LOGIN, same customer.id, 60m, current excluded)
- f.failed_25m (25m), f.failed_logins_20m (20m), f.failed_logins_30m (30m), f.failed_logins_45m (45m), f.failed_logins_60m (60m) (count failed LOGIN, same customer.id, current excluded)
- f.last_memo (memo of latest earlier TRANSFER, same account_id)
- f.last_out_memo (memo of latest earlier TRANSFER or MFS_CASHOUT, same account_id)
- f.last_reset_method (method of latest earlier PASSWORD_RESET, same customer.id)
- f.new_device (new_device_id of latest earlier DEVICE_CHANGE, same customer.id)
- f.mins_since_device_change, f.mins_since_fail, f.mins_since_login, f.mins_since_reset, f.mins_since_sim_swap (same customer.id), f.mins_since_out (same account_id)
- f.out_count_10m, f.out_count_15m, f.out_count_20m, f.out_count_25m, f.out_count_30m, f.out_cnt_60m (count outgoing payments [TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY], same account_id, current excluded)
- f.out_sum_15m, f.out_sum_30m, f.out_sum_60m, f.out_sum_90m (sum outgoing payments, current excluded), f.out_sum_30m_inc (30m, current counts)
- f.out_new_sum_90m (sum earlier TRANSFER where first_seen is missing/null, same account_id, 90m, current excluded)
- f.tr_max_60m (max amount earlier TRANSFER, same account_id, 60m, current excluded)

CRITICAL RULES:
1. If a condition mentions ANY metric or sliding window NOT in the official list above (e.g. "risk score", "failed logins in 15 minutes", "outgoing payments in 45 minutes"), set "fact" to "__undefined__.missing" — NEVER invent or approximate with another keyword!
2. Strict JSON types: "the number 1" -> 1 (number), "the string \\"7000\\"" -> "7000" (string), true/false -> boolean.
3. Published enums: rails (NPSB, BEFTN, RTGS, INTERNAL), segments (STUDENT, SALARIED, BUSINESS, ELDERLY, EXPAT_FAMILY, GENERAL), age_band (18-25, 26-35, 36-45, 46-59, 60+), entry_mode (ONLINE, POS), verdict (FRAUD, LEGIT), event.type (LOGIN, DEVICE_CHANGE, SIM_SWAP, PASSWORD_RESET, BENEFICIARY_ADD, TRANSFER, MFS_CASHOUT, CARD_TXN, BILL_PAY, SALARY_CREDIT, REMITTANCE_IN, ANALYST_VERDICT).
4. Operators: eq, neq, gt, gte, lt, lte, in, not_in, contains_any, is_missing (for is_missing set "value": null).
5. Combinators: {"all":[...]}, {"any":[...]}, {"not": cond}.
6. Output JSON object: { "compiled": [ { "id": "...", "when": ..., "then": { "decision": "APPROVE"|"HOLD"|"DECLINE", "reason": "ACCOUNT_TAKEOVER"|"MULE_ACTIVITY"|"SOCIAL_ENGINEERING_SCAM"|"CARD_TESTING"|"DORMANT_REACTIVATION"|"NONE", "freeze": boolean (only if DECLINE) }, "stop": boolean } ] }`;

function hasLlmKey() {
  return Boolean(config.groqApiKey || config.geminiApiKey);
}

/**
 * Translates an array of `{ id, text }` rules via Groq or Gemini at compile time ONLY.
 * Trap #1 strictly enforced: ONLY rule `{ id, text }` from SESSION_START / RULES_UPDATE
 * may ever be passed here — NEVER event payloads or customer `memo` fields.
 */
async function compileRulesWithLLM(ruleItems, timeoutMs = 5000) {
  if (!Array.isArray(ruleItems) || ruleItems.length === 0) {
    return [];
  }

  const userPayload = JSON.stringify(
    ruleItems.map((r) => ({ id: String(r.id), text: String(r.text) }))
  );

  if (config.geminiApiKey) {
    const model = config.geminiModel || 'gemini-2.5-flash';
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model
    )}:generateContent?key=${encodeURIComponent(config.geminiApiKey)}`;

    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
        contents: [
          {
            role: 'user',
            parts: [{ text: `Compile these rules to JSON:\n${userPayload}` }],
          },
        ],
        generationConfig: {
          temperature: 0,
          responseMimeType: 'application/json',
        },
      }),
    });

    if (!res.ok) {
      throw new Error(`Gemini API HTTP ${res.status}`);
    }
    const data = await res.json();
    const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (typeof rawText !== 'string') {
      throw new Error('Empty Gemini response');
    }
    const parsed = JSON.parse(rawText);
    return Array.isArray(parsed) ? parsed : parsed?.compiled;
  }

  if (config.groqApiKey) {
    const model = config.groqModel || 'llama-3.3-70b-versatile';
    const res = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${config.groqApiKey}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        model,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: `Compile these rules to JSON:\n${userPayload}` },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`Groq API HTTP ${res.status}`);
    }
    const data = await res.json();
    const rawText = data?.choices?.[0]?.message?.content;
    if (typeof rawText !== 'string') {
      throw new Error('Empty Groq response');
    }
    const parsed = JSON.parse(rawText);
    return Array.isArray(parsed) ? parsed : parsed?.compiled;
  }

  return null;
}

module.exports = {
  hasLlmKey,
  compileRulesWithLLM,
};
