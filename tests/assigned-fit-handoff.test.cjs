"use strict";

// Use the command, real doctrine reader/writer and actual fleet-duty steps.
// Time and the in-memory game authorities are isolated per test.
const test = require("node:test");
const assert = require("node:assert/strict");
const {dashboardFixture} = require("./local-market-dashboard-fixture.cjs");
const {HQ,SYSTEM,offer} = require("./local-market-fixture.cjs");
const FC = 4001, FIT = 7;

function world(count = 2) {
  const w = dashboardFixture(count);
  const [id] = w.ids;
  const rows = new Map();
  let reads=0, ticks=0, lookups=0;
  const store = {
    ensureTable(){},
    read(){ reads++; return {success:true,data:structuredClone(Object.fromEntries(rows))}; },
    write(_table,key,value) {
      if (w.reject) return {success:false,errorMsg:"write refused"};
      rows.set(key.slice(1),structuredClone(value));
      return {success:true};
    },
    flushTableSync(){return {success:true};},
  };
  const fleet = {fleetID:34,bossID:FC,members:new Map([FC,...w.ids.slice(0,2)].map(i=>[i,{charID:i}]))};
  const fc = {characterID:FC,corporationID:w.bot.corporationID,stationID:HQ,solarsystemid2:SYSTEM,shipID:101,shipTypeID:603};
  const original = w.deps.characterState.peekCharacterRecord;
  w.deps.characterState.peekCharacterRecord = key => Number(key)===FC?fc:original(key);
  Object.assign(w.deps,{
    fleetRuntime:{
      getMemberFleetForCharacter(key){lookups++;return fleet.members.has(key)?fleet:null;},
      getBossCharacterID:target=>target.bossID,
    },
    sessionRegistry:{findSessionByCharacterID:key=>key===FC?fc:null,getSessions:()=>[]},
    playerBotConfigurationRuntime:{getSettings:()=>({botFleetsEnabled:false,maxConcurrentWork:100,rosterSeedEnabled:false})},
    playerBotOverrideRuntime:{isOn:()=>false},
    logger:{warn:()=>{},info:()=>{}},
    playerBotOnlineCurveRuntime:{enabled:()=>false},
    path:require("node:path"),
  });
  w.deps.playerBotRuntime.hasBotProfile = key => !!w.deps.playerBotRuntime.getBotByCharacterID(key);
  w.deps.playerBotRuntime.listBots = ()=>w.roster;
  w.deps.playerBotSpaceRuntime.getActorSession = bot=>original(bot.characterID);
  w.deps.playerBotSpaceRuntime.getSpaceState = ()=>({inSpace:false});
  w.deps.playerBotAutonomyRuntime.wakeIndustryCycleStep = async()=>{};
  w.deps.fittingStore.findFittingByID=()=>w.noFit?null:{ownerID:FC,name:"Assigned Algos",fittingID:FIT};
  w.deps.playerBotFitPlanner.buildFitPlan=()=>({success:true,plan:{
    shipTypeID:32872,moduleTypeIDs:[2048],fitSlotPlan:[{typeID:2048,flagID:11,family:"low"}],
    droneTypeIDs:[],fighterTypeIDs:[],cargoPlan:[],
  }});
  w.books.set(32872,[offer(HQ,1)]);w.books.set(2048,[offer(HQ,1)]);
  const repository=w.deps.tableRepository.createTableRepository();
  const oldWrite=repository.write.bind(repository);
  repository.write=(table,key,value)=>table==="playerBots"?oldWrite(table,key,value):{success:true};
  const reload=()=>{
    const runtime=w.load("FleetCommandRuntime",`
      module.exports._testing.seedBotEnrollment=(id,fc)=>{
        doctrines.set(fc,{commanderID:fc,autonomous:true,active:true,fits:{}});
        enrolled.set(id,fc);
      };
    `,{
      setInterval:cb=>{ticks++;w.tick=cb;return {unref(){}};},
      setImmediate:cb=>{w.immediate=cb;}, clearInterval:()=>{},
    });
    runtime._testing.setStore(store);
    w.deps.playerBotFleetCommandRuntime=runtime;
    w.fleets=runtime;
  };
  reload();
  const issue=(action,args={})=>w.fleets.runCommand({commanderID:FC,action,args});
  const start=(args={botIDs:[id]},fit=FIT)=>{
    assert.ok(issue("set-type",{fleetType:"combat"}).success);
    if(fit) assert.ok(issue("set-fit",{fleetType:"combat",fittingID:fit,maxSpend:500}).success);
    assert.ok(issue("start",args).success);
  };
  const dutyDone=async()=>{
    const op=w.get();
    assert.equal(op.kind,"fleet-duty");
    await w.fleets.advanceFleetDuty(op,w.roster[0],{
      save:row=>w.ops.saveOperation(row),
      finish(row){row.stage="done";row.status="completed";w.ops.saveOperation(row);},
    });
    assert.equal(w.get().status,"completed");
    assert.equal(w.get().refitNeeded.fittingID,FIT);
  };
  const worker=()=>{
    const runtime=w.load("DirectorProcessRuntime","")._testing;
    runtime.deps.director=()=>({
      listActiveWorkEntries:()=>[],getBotDirectorAssignment:()=>({}),
      runDirector:async (bots)=>{w.received=bots.map(bot=>bot.characterID);return {};},
    });
    return runtime;
  };
  return Object.assign(w,{id,fleet,issue,start,dutyDone,worker,reloadFleet:reload,stats:()=>({reads,ticks,lookups})});
}

test("saved-fit start is protected before first refresh; ordinary duty keeps its previous timing",()=>{
  const w=world();
  w.start({},0);
  assert.equal(w.fleets.isEnrolled(w.id),false);
  assert.ok(w.issue("set-fit",{fleetType:"combat",fittingID:FIT}).success);
  assert.equal(w.fleets.isEnrolled(w.id),true);
  assert.equal(w.director.isBusy(w.id),true);
  assert.deepEqual(w.fleets.enrolledIDs().sort(),w.ids);
  assert.equal(w.get(),null);
});

test("Accelerated duty completes before refresh; a stale autonomous upgrade cannot take its place",async()=>{
  const w=world();
  w.start();
  w.fleets._testing.reconcileBot(w.id,w.fleets.getDoctrine(FC));
  await w.dutyDone();
  const original=w.get();
  w.now+=1007;
  const decision=w.ops.startShipUpgrade("Pilot0","mining",{autonomous:true,marketStationID:60005686});
  assert.equal(decision.success,false);
  assert.deepEqual(w.get(),original);
  assert.equal(w.director.isBusy(w.id),true);
  assert.equal(w.fleets._testing.memberState(w.id).refitAttempts,0);
});

test("normal start, first roster refresh, 20s cooldown and one saved fit with no reissue",async()=>{
  const w=world();
  w.start();
  w.tick();
  await w.dutyDone();
  const initial=w.get();
  for(const delta of [5000,5000,5000,4999]){
    w.now+=delta;w.tick();
    assert.deepEqual(w.get(),initial);
    assert.equal(w.director.isBusy(w.id),true);
  }
  w.now++;w.tick();
  const order=w.get();
  assert.equal(order.kind,"fit");
  assert.equal(order.fittingID,FIT);
  assert.equal(order.fleetDutyCommanderID,FC);
  assert.equal(order.autonomous,false);
  assert.equal(order.marketStationID,HQ);
  w.now+=25000;w.tick();
  assert.deepEqual(w.get(),order);
  assert.equal(w.fleets._testing.memberState(w.id).refitAttempts,1);
});

test("reload uses the saved selection, cap, current commander and membership; stop releases immediately",()=>{
  const w=world();
  const [id,other]=w.ids;
  w.start({cap:1});
  w.reloadFleet();
  assert.deepEqual(w.fleets.enrolledIDs(),[id]);
  assert.equal(w.fleets.isEnrolled(other),false);
  w.tick();
  w.fleet.members.delete(id);
  assert.equal(w.fleets.isEnrolled(id),false);
  assert.equal(w.fleets.isEnrolled(other),true);
  w.fleet.bossID=5005;
  w.fleet.members.set(5005,{charID:5005});
  assert.equal(w.fleets.isEnrolled(other),false);
  w.fleet.bossID=FC;
  assert.ok(w.issue("stop").success);
  assert.equal(w.fleets.isEnrolled(other),false);
  w.reloadFleet();
  assert.equal(w.fleets.isEnrolled(other),false);
});

test("a rejected start never grants duty, even at the next refresh",()=>{
  const w=world();
  w.issue("set-type",{fleetType:"combat"});
  w.issue("set-fit",{fleetType:"combat",fittingID:FIT});
  w.reject=true;
  assert.throws(()=>w.issue("start"),/write refused/);
  w.fleets.reconcile();
  assert.equal(w.fleets.isEnrolled(w.id),false);
  assert.equal(w.get(),null);
});

test("a refused saved fit follows the original waived-duty path and stop releases the reservation",async()=>{
  const w=world();
  w.start();w.tick();await w.dutyDone();
  w.noFit=true;w.now+=20000;w.tick();
  assert.equal(w.get().kind,"fleet-duty");
  assert.equal(w.get().fitWaivedForType,"combat");
  assert.ok(w.issue("stop").success);
  assert.equal(w.fleets.isEnrolled(w.id),false);
});

test("the separate director excludes selected pilots from fresh snapshots and stale dispatch batches",async()=>{
  const w=world(), worker=w.worker();
  const [id,other]=w.ids;
  const initial=worker.buildSnapshot(w.now).idle.map(b=>b.id);
  assert.ok(initial.includes(id));
  w.start();
  assert.deepEqual(worker.buildSnapshot(w.now).idle.map(b=>b.id),[other]);
  await worker.execute(initial);
  assert.deepEqual(w.received,[other]);
});

test("a human selection supersedes a bot-led roster before the next refresh",()=>{
  const w=world();
  // Let the original reconciliation see a temporary bot fleet first.
  const other=w.ids[1];
  const members=w.fleet.members;
  members.delete(FC);
  w.fleet.bossID=other;
  w.fleets._testing.botFleets.set(w.fleet.fleetID,{commanderID:other});
  w.fleets._testing.seedBotEnrollment(w.id,other);
  assert.equal(w.fleets.isEnrolledInPersonFleet(w.id),false);
  members.set(FC,{charID:FC});
  w.fleet.bossID=FC;
  w.start();
  assert.equal(w.fleets.isEnrolledInPersonFleet(w.id),true);
});

test("lost fleet lookup keeps the last valid selection without blocking unrelated upgrades",()=>{
  const w=world();
  w.start();
  w.deps.fleetRuntime.getMemberFleetForCharacter=()=>{throw Error("temporarily unavailable");};
  assert.equal(w.fleets.isEnrolled(w.id),true);
  assert.equal(w.ops.startShipUpgrade("Pilot0","mining",{autonomous:true}).success,false);
  assert.equal(w.get(),null);
  assert.equal(w.ops.startShipUpgrade("Pilot1","mining",{autonomous:true}).success,true);
});

test("a failing final guard defers only the autonomous order without any debit",()=>{
  const w=world();
  w.fleets.hasAssignedFleetFit=()=>{throw Error("not ready");};
  const result=w.ops.startShipUpgrade("Pilot0","mining",{autonomous:true});
  assert.equal(result.success,false);
  assert.equal(result.deferred,true);
  assert.equal(w.get(),null);
  assert.equal(w.grants+w.purchases+w.sync,0);
  assert.equal(w.ops.startShipUpgrade("Pilot0","mining",{}).success,true);
});

test("the commander can change selections, clear a fit and stop without blocking ordinary service",()=>{
  const w=world();
  const [id,other]=w.ids;
  w.start({botIDs:[id]});
  assert.deepEqual(w.fleets.enrolledIDs(),[id]);
  w.issue("start",{botIDs:[other]});
  assert.deepEqual(w.fleets.enrolledIDs(),[other]);
  w.issue("set-fit",{fleetType:"combat",fittingID:0});
  assert.equal(w.fleets.hasAssignedFleetFit(other),false);
  w.tick();
  assert.equal(w.fleets.isEnrolled(other),true);
  assert.equal(w.get(other).kind,"fleet-duty");
  w.issue("stop");
  assert.equal(w.fleets.isEnrolled(other),false);
});

test("3000 guard checks do not activate timers, reload directives or walk unrelated fleets",()=>{
  const w=world(3000);
  for(const id of w.ids) assert.equal(w.fleets.hasAssignedFleetFit(id),false);
  assert.deepEqual(w.stats(),{reads:1,ticks:0,lookups:0});
  w.start();
  const before=w.stats();
  const selected=w.ids.filter(id=>w.fleets.hasAssignedFleetFit(id));
  assert.deepEqual(selected,[w.id]);
  const after=w.stats();
  assert.equal(after.reads,before.reads);
  assert.equal(after.ticks,before.ticks);
  assert.ok(after.lookups-before.lookups<=w.ids.length+2);
});

// Evaluate the production commit block inside its full module. The budget
// starts a real doctrine at the last await, after this order was chosen.
test("a saved fit arriving at the final rearm yield wins over a stale Director commit",async()=>{
  const w=world();
  const path=require("node:path");
  const root=require("./local-market-fixture.cjs").root;
  const source=require("node:fs").readFileSync(path.join(root,
    "integration/server/server/src/services/playerbots/playerBotDirectorRuntime.js"),"utf8");
  const first=source.indexOf('if (["combat", "agent-mission", "sovereignty"].includes(assignment.kind))');
  const last=source.indexOf("// GM outfitting is asynchronous",first);
  assert.ok(first>0 && last>first);
  let starts=0;
  w.ops.startCombat=()=>{starts++;return {success:true};};
  const director=w.load("DirectorRuntime",`
    module.exports.commit=async (bot, budget, skipped)=>{
      let assignmentAttempts=0;
      const assignment={kind:"combat",mode:"security"},now=Date.now();
      do {
        ${source.slice(first,last)}
        return result;
      } while(false);
      return null;
    };`);
  const skipped=[];
  const commit=action=>director.commit(w.roster[0],{async waitFor(){action();}},bot=>skipped.push(bot.characterID));
  assert.equal(await commit(()=>w.start()),null);
  assert.deepEqual(skipped,[w.id]);
  assert.equal(starts,0);
  assert.equal((await commit(()=>w.issue("stop"))).success,true);
  assert.equal(starts,1);
});

test("reloading a pending fleet refit preserves the assigned origin without duplicating an order",async()=>{
  const w=world();
  w.start();
  w.tick();
  await w.dutyDone();
  const previous=w.get();
  w.reload();
  w.reloadFleet();
  assert.equal(w.director.isBusy(w.id),true);
  w.now+=20001;
  w.fleets.reconcile();
  const next=w.get();
  assert.notEqual(next.operationID,previous.operationID);
  assert.equal(next.kind,"fit");
  assert.equal(next.fittingID,FIT);
  assert.equal(next.fleetDutyCommanderID,FC);
  w.reloadFleet();
  w.fleets.reconcile();
  assert.deepEqual(w.get(),next);
});
