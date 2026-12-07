// The payment guard, Concordium edition.
//
// The Celo edition of Payguard gated payments on allowlists and caps.
// Here the gate is identity: an agent-to-agent x402 payment is only
// approved when the counterparty carries a Verified by Concordium badge.
// Caps stay as a second line of defence. Every decision — approval or
// refusal, with the badge evidence — is appended to an accountability
// log shaped for EU AI Act (Article 12) record keeping: who acted, for
// whom, what was checked, what happened, and when.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export function createGuard({ badgeChecker, policy, logPath }) {
  const spentToday = new Map(); // day -> total micro-units approved
  // Seed today's spend from the accountability log so the daily cap
  // survives process restarts (each pay run is a fresh process).
  if (logPath && existsSync(logPath)) {
    const today = new Date().toISOString().slice(0, 10);
    for (const line of readFileSync(logPath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const r = JSON.parse(line);
        if (r.decision === "approved" && r.at?.slice(0, 10) === today &&
            Number.isSafeInteger(r.amountMicro) && r.amountMicro > 0) {
          spentToday.set(today, (spentToday.get(today) ?? 0) + r.amountMicro);
        }
      } catch { /* skip malformed log lines */ }
    }
  }

  function log(record) {
    if (!logPath) return;
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, JSON.stringify(record) + "\n");
  }

  return {
    // amountMicro: integer amount in the asset's smallest unit.
    // Returns { approved, reason, badge } and always writes a log record.
    async checkPayment({ counterparty, amountMicro, asset, purpose, now }) {
      const at = (now ?? new Date()).toISOString();
      const day = at.slice(0, 10);
      let badge;
      try {
        badge = await badgeChecker.check(counterparty);
      } catch (err) {
        badge = { verified: false, reason: "badge-check-error", detail: String(err?.message ?? err) };
      }
      let verdict;
      if (!Number.isSafeInteger(amountMicro) || amountMicro <= 0) {
        verdict = { approved: false, reason: "invalid-amount" };
      } else if (!badge.verified) {
        verdict = { approved: false, reason: `counterparty-not-verified:${badge.reason}` };
      } else if (asset !== policy.asset) {
        verdict = { approved: false, reason: "asset-not-allowed" };
      } else if (amountMicro > policy.perPaymentCapMicro) {
        verdict = { approved: false, reason: "over-per-payment-cap" };
      } else if ((spentToday.get(day) ?? 0) + amountMicro > policy.dailyCapMicro) {
        verdict = { approved: false, reason: "over-daily-cap" };
      } else {
        spentToday.set(day, (spentToday.get(day) ?? 0) + amountMicro);
        verdict = { approved: true, reason: "ok" };
      }
      log({
        at,
        actor: policy.agentName,
        accountableOwner: policy.accountableOwner,
        action: "x402-payment-check",
        counterparty,
        amountMicro,
        asset,
        purpose,
        badgeCheck: badge,
        decision: verdict.approved ? "approved" : "refused",
        reason: verdict.reason,
      });
      return { ...verdict, badge };
    },
  };
}
