"use strict";

// Doctrine hulls a bot could not reach or buy. A miss keeps that bot off the
// hull for 12 hours; three bots missing it keep everyone off it.
const DOCTRINE_MISS_MS = 12 * 3_600_000;
const MAX_DOCTRINE_MISS_ENTRIES = 5_000;
const SWEEP_INTERVAL_MS = 60_000;
const doctrineMisses = new Map(); // "characterID:hull" or "hull" -> { at, count }
let lastSweepAt = 0;
function noteDoctrineMiss(characterID, hullTypeID) {
  const hull = Number(hullTypeID) || 0;
  if (!hull) return;
  const now = Date.now();
  doctrineMisses.set(`${Number(characterID) || 0}:${hull}`, { at: now, count: 1 });
  const shared = doctrineMisses.get(String(hull));
  const fresh = shared && now - shared.at < DOCTRINE_MISS_MS;
  doctrineMisses.set(String(hull), { at: now, count: fresh ? shared.count + 1 : 1 });
  if (doctrineMisses.size > MAX_DOCTRINE_MISS_ENTRIES) {
    if (now - lastSweepAt >= SWEEP_INTERVAL_MS) {
      lastSweepAt = now;
      const cutoff = now - DOCTRINE_MISS_MS;
      for (const [k, v] of doctrineMisses) {
        if (!v || v.at < cutoff) doctrineMisses.delete(k);
      }
    }
    while (doctrineMisses.size > MAX_DOCTRINE_MISS_ENTRIES) {
      doctrineMisses.delete(doctrineMisses.keys().next().value);
    }
  }
}
function doctrineMissed(characterID, hullTypeID) {
  const own = doctrineMisses.get(`${Number(characterID) || 0}:${Number(hullTypeID) || 0}`);
  if (own && Date.now() - own.at < DOCTRINE_MISS_MS) return true;
  const shared = doctrineMisses.get(String(Number(hullTypeID) || 0));
  return Boolean(shared && Date.now() - shared.at < DOCTRINE_MISS_MS && shared.count >= 3);
}

module.exports = { noteDoctrineMiss, doctrineMissed, _testing: { reset: () => { doctrineMisses.clear(); lastSweepAt = 0; } } };
