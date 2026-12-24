"use strict";

// Run the same calls against an earlier addon via LOCAL_MARKET_ADDON.
// All authorities (including chat I/O) are local. No server, network or DB.
const assert = require("node:assert/strict");
const test = require("node:test");
const path = require("node:path");
const fs = require("node:fs");
const { dashboardFixture } = require("./local-market-dashboard-fixture.cjs");
const { root, HQ, HUB, REFINERY, offer } = require("./local-market-fixture.cjs");

const HULL = 32872, GUN = 3098, DRONE = 2456, AMMO = 215, FC = 401, SAVED = 8801;
const ROLE = "combat";
const LINK = "fitting://" + FC + "/" + SAVED;
const DNA = "fitting:" + HULL + ":" + GUN + ";2:" + DRONE + ";2:" + AMMO + ";100::";
const rows = [[GUN,27,1],[GUN,28,1],[DRONE,87,2],[AMMO,5,100]];
const full = [{typeID:HULL,quantity:1},{typeID:GUN,quantity:2},
  {typeID:DRONE,quantity:2},{typeID:AMMO,quantity:100}];

function loadChat(deps) {
  // Keep the client access gate, target authorization, link parsing, and
  // dispatcher. The overlay excludes unrelated EveJS services and UI helpers.
  const dir = path.join(root, "integration/server/server/src/services/chat");
  function load(file) {
    const mod = { exports: {} };
    const resolve = key => deps[path.basename(key)] || {
      CAPITAL_NPC_CHAT_COMMANDS: [], WORMHOLE_CHAT_COMMANDS: [], TRIG_DRIFTER_CHAT_COMMANDS: [],
      GATE_SKIN_CHAT_COMMANDS: [], CAPITAL_NPC_HELP_LINES: [], WORMHOLE_HELP_LINES: [],
      TRIG_DRIFTER_HELP_LINES: [], GATE_SKIN_HELP_LINES: [], POS_HELP_LINES: [],
    };
    Function("require", "module", "__dirname", fs.readFileSync(path.join(dir, file), "utf8"))(resolve, mod, dir);
    return mod.exports;
  }
  Object.assign(deps, {
    path, accountRoleProfiles: { normalizeRoleValue: value => BigInt(value || 0), ROLEMASK_VIEW: 1n },
    commandArguments: { normalizeCommandName: value => String(value || "").trim().toLowerCase() },
    commandReplies: { handledResult: (_hub, _session, _options, message) => ({ handled:true, message }) },
  });
  deps.commandAccess = load("commands/commandAccess.js");
  return load("chatCommands.js").executeClientChatCommand;
}

function scenario() {
  const f = dashboardFixture();
  const { deps, ids:[id], roster:[bot] } = f;
  const actor = { characterID: FC, corporationID: bot.corporationID, allianceID: 0 };
  const fleet = { fleetID: 77, creatorCharID: FC, members: new Map([[FC,{}],[id,{}]]) };
  const saved = { name:"Precise", fittingID:SAVED, ownerID:FC, shipTypeID:HULL, fitData:structuredClone(rows) };
  f.books.clear();
  for (const {typeID,quantity} of full) f.books.set(typeID,[offer(HQ,quantity)]);
  f.wallet = 500;
  f.onShip = [];
  f.pilotLevel = 4;
  f.flags = [27,28];
  f.linked = false;
  const memberFleet = who => f.linked && fleet.members.has(who) ? fleet : null;
  const reader = deps.characterState.peekCharacterRecord;
  deps.characterState.peekCharacterRecord = who => who === FC ? actor : reader(who);
  deps.playerBotRuntime.listBots = () => f.roster;
  const lookupType = deps.itemTypeRegistry.resolveItemByTypeID;
  deps.itemTypeRegistry.resolveItemByTypeID = typeID => ({
    ...lookupType(typeID), categoryID: typeID === GUN ? 7 : typeID === DRONE ? 18 : typeID === AMMO ? 8 : 6,
    name:"Item" + typeID, volume:1,
  });
  Object.assign(deps.liveFittingState, {
    getTypeAttributeValue: (typeID, key) => key === "capacity" ? 400 :
      typeID === GUN && key === "requiredSkill1" ? 3300 :
      typeID === GUN && key === "requiredSkill1Level" ? 4 : 0,
    getRequiredSlotFamily: typeID => typeID === GUN ? "hi" : "",
    isShipFittingFlag: flagID => f.flags.includes(flagID),
    getSlotFlagsForFamily: name => name === "hi" ? f.flags : [],
    typeHasEffectName: (typeID, effect) => typeID === GUN && ["hiPower","turretFitted"].includes(effect),
    isChargeCompatibleWithModule: (typeID, charge) => typeID === GUN && charge === AMMO,
  });
  Object.assign(deps, {
    fittingStore: { findFittingByID: key => key === SAVED ? saved : null },
    skillState: { getCachedCharacterSkillMap: () => new Map([[3300, {trainedSkillLevel:f.pilotLevel}]]) },
    playerBotFitResources: { fitsResources: () => !f.overloaded },
    playerBotShipReadinessRuntime: f.load("ShipReadinessRuntime","", {
      process: { env: { EVEJS_PLAYER_BOTS_SHIP_READINESS: "0" } },
    }),
    fleetRuntime: { getFleetForCharacter: memberFleet, getMemberFleetForCharacter: memberFleet,
      getBossCharacterID: () => fleet.creatorCharID },
    sessionRegistry: { findSessionByCharacterID: who => who === FC ? actor : null },
    playerBotProvisioningRuntime: { DEFAULT_STARTING_CAPITAL: 100 },
    playerBotGmOutfitRuntime: { enabled: () => !!f.gm, costOf: () => 0,
      outfit: () => { f.grants++; return {success:true}; } },
  });
  deps.playerBotFitPlanner = f.load("FitPlanner","");
  // Reload without the dashboard unit suite's skill and budget overrides.
  f.ops = deps.playerBotOperationRuntime = f.load("OperationRuntime","nextShipUpgrade = () => fixture.rung;");
  const orders = f.load("FleetOrdersRuntime","");
  const command = f.load("FleetCommandRuntime","module.exports.testRefit = refitFor;");
  const chat = loadChat(deps);
  const invoke = (value, options) => chat(actor, value, {}, options);
  const enterFleet = () => { f.linked = true; f.human = true; };
  const order = message => {
    enterFleet();
    return orders.onFleetMessage({ roomName:"fleet_77", authorCharacterID: FC, message });
  };
  const duty = max => {
    enterFleet();
    return command.testRefit({ commanderID:FC, fleetType:ROLE, fits:{ [ROLE]:SAVED },
      fitSpend:{ [ROLE]:max } }, bot, {}, {operationID:"previous"});
  };
  const direct = max => f.ops.startSavedFitting(bot.characterName,SAVED,actor,max);
  return Object.assign(f,{ actor, bot, fleet, saved, invoke, order, duty, direct, enterFleet });
}

function exact(f, { fleet=false, dna=false, max=400, station=HQ } = {}) {
  const op = f.get();
  assert.ok(op);
  assert.equal(op.kind,"fit");
  assert.equal(op.autonomous,false);
  assert.equal(op.dashboardUpgrade,undefined);
  assert.equal(op.fittingID,dna ? HULL : SAVED);
  assert.equal(op.fittingOwnerID,dna ? 0 : FC);
  assert.equal(op.fittingRequestedByCharacterID,FC);
  assert.equal(op.fleetDutyCommanderID,fleet ? FC : undefined);
  assert.equal(op.hullTypeID,HULL);
  assert.equal(op.spent,0);
  assert.equal(op.maxSpend,max);
  assert.deepEqual(op.moduleTypeIDs,[GUN,GUN]);
  assert.deepEqual(op.fitSlotPlan,[{typeID:GUN,flagID:27,family:"hi"},{typeID:GUN,flagID:28,family:"hi"}]);
  assert.deepEqual(op.droneTypeIDs,[DRONE,DRONE]);
  assert.deepEqual(op.fitCargoPlan,[{typeID:AMMO,quantity:100,ammunition:true}]);
  assert.deepEqual(f.ops.getUpgradePackageNeeds(op),full);
  assert.equal(op.marketStationID,station);
  assert.equal(f.sessions + f.grants + f.purchases,0);
  assert.equal(f.pass().retargeted,0);
  assert.deepEqual(f.get(),op);
}

test("direct authorized saved fitting buys at HQ and preserves exact slots", () => {
  const f=scenario();
  const result=f.direct();
  assert.equal(result.success,true,result.message);
  exact(f);
});


for(const [route,line] of [
  ["saved ID","/playerbots fit Pilot0 "+SAVED+" 120.25"],
  ["fitting link","/playerbots fit Pilot0 "+LINK+" 120.25"],
  ["private fitbot ID","/fitbot "+SAVED+" 120.25"],
  ["private fitbot link","/fitbot "+LINK+" 120.25"],
]) {
  test(route+" goes through the client command dispatcher with the supplied cap", () => {
    const f=scenario();
    const response=f.invoke(line,{playerbotPrivateTargetCharacterID:f.ids[0]});
    assert.ok(response.handled);
    assert.ok(f.get(),response.message);
    exact(f,{max:120.25});
  });
}

test("an authorized player in the same fleet can issue an exact fit without making the pilot autonomous", () => {
  const f=scenario();
  f.enterFleet();
  f.actor.corporationID=98000044;
  const result=f.invoke("/playerbots fit Pilot0 "+LINK);
  assert.ok(f.get(),result.message);
  exact(f);
});

for(const [route,message] of [["link",LINK],["ship DNA",DNA]]) {
  test("fleet message "+route+" resolves into a paid fit under the issuing commander's identity", () => {
    const f=scenario();
    const result=f.order(message);
    assert.equal(result?.actions[0].type,"fit");
    assert.equal(result.results[0].success,true,result.results[0].message);
    exact(f,{fleet:true,dna:message===DNA});
  });
}

test("fleet duty refit uses the commander's saved ID and exact spend ceiling", () => {
  const f=scenario();
  assert.equal(f.duty(118.75)?.success,true);
  exact(f,{fleet:true,max:118.75});
});

test("fleet GM assistance still takes its own branch without creating a market order", async () => {
  const f=scenario();
  f.gm=true;
  const result=f.order(DNA);
  assert.equal((await result.results[0]).success,true);
  assert.equal(f.grants,1);
  assert.equal(f.get(),null);
  assert.equal(f.checks.length+f.sync,0);
});

test("authority checks reject outsiders, unowned fits and non-commanders before selection", () => {
  for(const line of ["/playerbots fit Pilot0 "+SAVED,"/fitbot "+LINK]) {
    const f=scenario();
    f.actor.corporationID=101;
    const result=f.invoke(line,{playerbotPrivateTargetCharacterID:f.ids[0]});
    assert.match(result.message,/only control playerbots/);
    assert.equal(f.get(),null);
    assert.equal(f.sync+f.checks.length,0);
  }
  const g=scenario();
  g.saved.ownerID=909;
  assert.equal(g.direct().success,false);
  assert.equal(g.order(LINK).results[0].success,false);
  assert.equal(g.sync+g.checks.length,0);
  const h=scenario();
  h.fleet.creatorCharID=201;
  assert.equal(h.order(DNA),null);
  assert.equal(h.get(),null);
  assert.equal(h.checks.length,0);
});

test("missing records, duplicate slots, insufficient skills and unusable fits never reach the market", () => {
  for (const change of [
    f=>f.saved.fitData.push([GUN,27,1]), f=>f.pilotLevel=3, f=>f.overloaded=true,
    f=>f.deps.fittingStore.findFittingByID=()=>null,
  ]) {
    const f=scenario();
    change(f);
    assert.equal(f.direct().success,false);
    assert.equal(f.get(),null);
    assert.equal(f.checks.length+f.sync+f.purchases,0);
  }
});

// Use the real Damage Control II -> I ladder substitution. The injected
// skill table deliberately makes only the II module require level four.
function damageControl() {
  const f=scenario();
  const progression=f.deps.playerBotFitProgression=f.load("FitProgression","");
  assert.deepEqual(progression.MODULE_SUBSTITUTIONS[2048],[2046]);
  f.saved.fitData=[[2048,11,1]];
  const registry=f.deps.itemTypeRegistry;
  const resolve=registry.resolveItemByTypeID;
  registry.resolveItemByTypeID=id=>[2048,2046].includes(id) ? {...resolve(id),categoryID:7} : resolve(id);
  Object.assign(f.deps.liveFittingState,{
    getTypeAttributeValue:(id,key)=>key==="capacity" ? 400 : id===2048 &&
      key==="requiredSkill1" ? 3300 : id===2048 && key==="requiredSkill1Level" ? 4 : 0,
    getRequiredSlotFamily:id=>[2048,2046].includes(id) ? "lo" : "",
    isShipFittingFlag:flag=>flag===11,
    getSlotFlagsForFamily:()=>[11],
  });
  for (const type of [2048,2046]) f.books.set(type,[offer(HQ,1)]);
  return f;
}

test("the exact slot plan cannot be replaced by a stocked module variant", () => {
  const f=damageControl();
  f.books.delete(2048);
  assert.ok(f.direct().success);
  assert.equal(f.get().marketStationID,HUB);
  assert.deepEqual(f.get().fitSlotPlan,[{typeID:2048,flagID:11,family:"lo"}]);
});

test("personal budget is capped after protected capital, including zero available funds", () => {
  for(const [wallet,requested,max,station] of [[205,190,105,HQ],[204.99,190,104.99,HUB],
    [500,104.99,104.99,HUB],[100,200,0,HUB],[500,null,400,HQ]]) {
    const f=scenario();
    f.wallet=wallet;
    assert.ok(f.direct(requested).success);
    exact(f,{max,station});
  }
});

test("explicit zero on saved fits never falls back to the entire wallet", () => {
  for (const id of [SAVED, LINK]) {
    const f = scenario();
    f.invoke("/playerbots fit Pilot0 " + id + " 0");
    assert.equal(f.get(), null);
    assert.equal(f.direct(0).success, false);
  }
});

test("cold scalar prices enforce the exact cent boundary and do not rely on a much pricier hub", () => {
  for(const [price,station] of [[22,HQ],[22.01,HUB]]) {
    const f=scenario();
    f.refCold=true;
    for(const {typeID,quantity} of full) f.books.get(typeID).push(offer(HUB,quantity,10));
    f.books.get(HULL)[0].price=price;
    assert.ok(f.direct().success);
    exact(f,{station});
  }
});

test("saved fit keeps the complete package when the local hangar or current hull already has parts", () => {
  const f=scenario();
  f.character.shipTypeID=HULL;
  f.hangars[HQ]={[GUN]:2,[AMMO]:100};
  f.books.get(GUN)[0].quantity=1;
  assert.ok(f.direct().success);
  exact(f,{station:HUB});
});

test("local order is current dock first, then same-system HQ, with registered markets still first", () => {
  for (const [currentStock,registered,station] of [[true,0,REFINERY],[false,0,HQ],[true,60005686,60005686]]) {
    const f=scenario();
    f.character.structureID=REFINERY;
    f.registered=registered;
    for(const {typeID,quantity} of full) {
      if(currentStock) f.books.get(typeID).push(offer(REFINERY,quantity));
      if(registered) f.books.get(typeID).push(offer(registered,quantity));
    }
    assert.ok(f.direct().success);
    exact(f,{station});
  }
});

test("a commanded fit cannot bypass bot access, ownership, docking, security or full supply", () => {
  for(const change of [
    f=>f.noMarket=true, f=>f.noDock=true, f=>f.offline=true, f=>f.oneWay=HULL,
    f=>f.noHull=f.character.shipTypeID, f=>f.structures.get(HQ).unanchoring=true,
    f=>f.structures.get(HQ).ownerCorpID++, f=>f.security=NaN, f=>f.security=.1,
    f=>f.books.clear(), f=>f.books.get(AMMO)[0].quantity--,
  ]) {
    const f=scenario();
    change(f);
    assert.ok(f.order(LINK).results[0].success);
    exact(f,{fleet:true,station:HUB});
  }
});

test("other upgrades stay outside local selection under player control, and old callers keep their contract", () => {
  const f=scenario();
  f.enterFleet();
  assert.equal(f.ops.findUpgradeMarketStation(f.bot,{ ...f.rung,kind:"fit" }),HUB);
  assert.equal(f.ops.findUpgradeMarketStation(f.bot,f.rung,null,{autonomous:true}),HUB);
  assert.equal(f.checks.length,0);
  f.wallet=2000;
  f.books.set(211,[offer(HQ,900)]);
  const command=f.command();
  assert.equal(command.success,true,command.message);
  assert.equal(f.get().marketStationID,HUB);
  assert.equal(f.get().autonomous,false);
  assert.equal(f.checks.length,0);
});


test("readiness off: lacking the exact module skill rejects the order even if a substitute is flyable", () => {
  const f=damageControl();
  f.pilotLevel=3;
  const result=f.direct();
  assert.equal(result.success,false,result.message);
  assert.equal(f.get(),null);
  assert.equal(f.sync+f.checks.length+f.refs.length+f.seen.flush,0);
});

test("readiness on: do not quote a flyable substitute for the assigned module", () => {
  const f=damageControl();
  f.deps.playerBotShipReadinessRuntime=f.load("ShipReadinessRuntime","", {
    process: { env: { EVEJS_PLAYER_BOTS_SHIP_READINESS: "1" } },
  });
  f.pilotLevel=3;
  const queried=[];
  const score=f.quote;
  f.quote=needs=>{ queried.push(structuredClone(needs)); return score(needs); };
  // Readiness permits initial planning. The final fitting still needs the exact skill.
  const result=f.direct();
  assert.equal(result.success,true,result.message);
  assert.deepEqual(result.operation.moduleTypeIDs,[2048]);
  assert.equal(f.ops.canUseRung(f.bot,result.operation,{fresh:true}),false);
  assert.equal(queried.length,1);
  const compare=(a,b)=>a.typeID-b.typeID;
  assert.deepEqual([...queried[0]].sort(compare),[{typeID:2048,quantity:1},{typeID:HULL,quantity:1}]);
  assert.equal(f.get().marketStationID,HQ);
  assert.deepEqual(f.get().fitSlotPlan,[{typeID:2048,flagID:11,family:"lo"}]);
});

test("cold scalar prices missing an item cannot grant priority using an inflated remote quote", () => {
  const f=scenario();
  f.refCold=true;
  f.price=id=>id===DRONE ? 0 : 1;
  for(const {typeID,quantity} of full) f.books.get(typeID).push(offer(HUB,quantity,10));
  assert.equal(f.direct().success,true);
  exact(f,{station:HUB});
});

test("an absent issuer and a conflicting commander retain legacy station selection", () => {
  for (const [session,commander] of [[null,0],[{characterID:FC},FC+1]]) {
    const f=scenario();
    f.saved.ownerID=f.bot.characterID;
    const result=f.ops.startSavedFitting(f.bot.characterName,SAVED,session,null,{fleetDutyCommanderID:commander});
    assert.equal(result.success,true,result.message);
    assert.equal(result.operation.marketStationID,HUB);
    assert.equal(result.operation.autonomous,false);
    assert.equal(f.checks.length,0);
  }
});

test("a previously authorized fleet retry without a live session retains commander and access checks", () => {
  const f=scenario();
  f.enterFleet();
  f.saved.ownerID=f.bot.corporationID;
  const result=f.ops.startSavedFitting(f.bot.characterName,SAVED,null,null,{fleetDutyCommanderID:FC});
  assert.equal(result.success,true,result.message);
  assert.equal(result.operation.marketStationID,HQ);
  assert.equal(result.operation.fleetDutyCommanderID,FC);
  assert.equal(result.operation.fittingRequestedByCharacterID,null);
  assert.equal(result.operation.autonomous,false);
});

test("a private order without a managed target is refused and duplicate fitting requests cannot replace an active fit", () => {
  const f=scenario();
  assert.match(f.invoke("/fitbot "+LINK).message,/private chat/);
  assert.equal(f.get(),null);
  const result=f.direct();
  assert.equal(result.success,true,result.message);
  const before=f.get();
  const refused=f.direct();
  assert.equal(refused.success,false);
  f.pass();
  assert.deepEqual(f.get(),before);
  assert.equal(f.seen.flush,1);
});

test("a manually supplied fit-shaped object or symbol cannot opt a caller into local selection", () => {
  const f=scenario();
  f.enterFleet();
  const plan=f.deps.playerBotFitPlanner.buildFitPlan(f.saved).plan;
  const rung={...plan,hullTypeID:HULL,fitCargoPlan:plan.cargoPlan};
  for(const purpose of ["saved-fit-market",Symbol("saved-fit-market")]) {
    assert.equal(f.ops.findUpgradeMarketStation(f.bot,rung,null,{purpose,autonomous:false}),HUB);
  }
  assert.equal(f.checks.length,0);
});

test("unavailable synchronous quotes cannot create a station-zero fit or a planning wait", () => {
  for(const bad of [null,undefined,{}]) {
    const f=scenario();
    f.economy.findSellStationsForPackage=()=>bad;
    const result=f.direct();
    assert.equal(result.success,false,result.message);
    assert.equal(f.get(),null);
    assert.equal(f.ops._testing.localUpgradeWaits.size,0);
    assert.equal(f.seen.flush,0);
  }
});
