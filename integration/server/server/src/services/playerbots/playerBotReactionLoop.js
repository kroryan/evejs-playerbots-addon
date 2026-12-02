"use strict";

// A steady 4-second beat for everything that must react like a player,
// independent of the director's batches: intruder and grudge scans, kill and
// loss chat (killmail polling), and the brain bridge with its chat listener.
// Before this, all of it rode on director think steps and could go quiet.

const BEAT_MS = 4_000;
const FIRST_BEAT_MS = 30_000;
const state = { running: false, ticks: 0, lastError: null, timer: null };

function beat() {
  try {
    if (require("../../gameStore").isShutdownInProgress?.()) {
      stop();
      return;
    }
  } catch (_) {}
  state.ticks += 1;
  const now = Date.now();
  try { require("./playerBotBrainBridge").start(); } catch (error) { state.lastError = `bridge: ${error.message}`; }
  try { require("./playerBotFightBackRuntime").scanIntruders(now); } catch (error) { state.lastError = `scan: ${error.message}`; }
  try { require("./playerBotBrainBridge").pollKillmails(now); } catch (error) { state.lastError = `killmails: ${error.message}`; }
  if (state.ticks % 15 === 0) {
    try { require("./playerBotGangRuntime").maintain(now); } catch (error) { state.lastError = `gangs: ${error.message}`; }
  }
  if (state.ticks % 75 === 0) {
    try {
      const bots = require("./playerBotRuntime");
      const roster = typeof bots.getPlanningRoster === "function" ? bots.getPlanningRoster() : bots.listBots();
      require("./playerBotCapitalRuntime").buyCapitals(roster, now);
      // Structure fights bring capitals (dreadnoughts siege structures).
      const operations = require("./playerBotOperationRuntime");
      const active = typeof operations.listActiveOperationRecords === "function" ? operations.listActiveOperationRecords() : [];
      for (const job of active) {
        if (job && job.kind === "combat" && job.mode === "nullsec-conflict" && job.patrolEntityID) {
          require("./playerBotCapitalRuntime").commit(Number(job.corporationID) || 0, Number(job.targetSystemID) || 0, "structure");
        }
      }
    } catch (error) { state.lastError = `capitals: ${error.message}`; }
  }
}

function install() {
  if (state.timer) return;
  const kick = setTimeout(() => {
    try {
      if (require("../../gameStore").isShutdownInProgress?.()) {
        stop();
        return;
      }
    } catch (_) {}
    state.running = true;
    try { require("./playerBotDirectorProcessRuntime").start(); } catch (error) { state.lastError = `director: ${error.message}`; }
    state.timer = setInterval(beat, BEAT_MS);
    if (state.timer.unref) state.timer.unref();
    beat();
  }, FIRST_BEAT_MS);
  if (kick.unref) kick.unref();
  state.timer = kick;
}

function stop() {
  if (state.timer) {
    clearTimeout(state.timer);
    clearInterval(state.timer);
    state.timer = null;
  }
  state.running = false;
  try { require("./playerBotDirectorProcessRuntime").stop?.(); } catch (_) {}
}

function status() {
  return { running: state.running, ticks: state.ticks, lastError: state.lastError };
}

module.exports = { install, stop, status, _testing: { beat, state } };
