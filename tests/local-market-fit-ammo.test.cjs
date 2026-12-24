"use strict";

// Synthetic fit with isolated inventory, market and Dogma providers.
const test = require("node:test");
const assert = require("node:assert/strict");
const { dashboardFixture } = require("./local-market-dashboard-fixture.cjs");
const { HQ, HUB, offer } = require("./local-market-fixture.cjs");

const ship = 32872, ammo = 215, gun = 3098;
const rows = [[2048,11,1],[gun,27,1],[gun,28,1],[2456,87,2],[ammo,5,100]];
const sample = { stored:{ fittingID:6, ownerID:91000013, name:"Algos", shipTypeID:ship, fitData:rows }, items:[
    { typeID:ship,categoryID:6,groupID:420,capacity:350,capacityAttribute:null },
    { typeID:2048,categoryID:7,groupID:60,volume:5 },
    { typeID:gun,categoryID:7,groupID:74,volume:5,capacity:.5 },
    { typeID:2456,categoryID:18,groupID:100,volume:5 },
    { typeID:ammo,categoryID:8,groupID:85,volume:.0025,compatible:true },
    { typeID:222,categoryID:8,groupID:85,volume:.0025,compatible:true },
    { typeID:211,categoryID:8,groupID:384,volume:.015,compatible:false },
  ] };
assert.deepEqual(sample.stored.fitData,rows);
const required = quantity => ({typeID:ammo,quantity,ammunition:true});

function shop() {
  const f=dashboardFixture(), bot=f.roster[0], {deps}=f;
  const types=new Map(structuredClone(sample.items).map(t=>[t.typeID,t]));
  const hull=types.get(ship);
  const list=[], trades=[], loadRequests=[];
  const session=f.character;
  const oldShip=session.shipID;
  const saved=structuredClone(sample.stored);
  let serial=9988;
  const at=(locationID,flagID,typeID)=>list.filter(item=>item.locationID===locationID &&
    (flagID==null || item.flagID===flagID) && (!typeID || item.typeID===typeID) && item.quantity>0);
  const count=(loc,flag,type)=>at(loc,flag,type).reduce((sum,i)=>sum+i.quantity,0);
  const add=(typeID,quantity,locationID=HQ,flagID=4)=>{
    const item={...types.get(typeID),typeID,itemID:++serial,ownerID:bot.characterID,quantity,locationID,flagID};
    list.push(item);
    return item;
  };
  const find=id=>list.find(item=>item.itemID===id && item.quantity>0);
  const move=(itemID,quantity,locationID,flagID)=>{
    const item=find(itemID);
    if(!item) return {success:false,message:"missing stack"};
    const moved=Math.min(quantity,item.quantity);
    item.quantity-=moved;
    add(item.typeID,moved,locationID,flagID);
    return {success:true,moved};
  };
  const loaded=()=>at(session.shipID).filter(i=>i.categoryID===8 && i.flagID>=27 && i.flagID<=34);
  const cargo=()=>count(session.shipID,5,ammo);
  f.wallet=500;
  f.books.clear();
  for(const type of types.values()) f.books.set(type.typeID,[offer(HQ,1000000,1)]);
  const inventory=deps.playerBotInventoryRuntime;
  Object.assign(inventory,{
    countCargo:(_,id)=>count(session.shipID,5,id),
    unloadExcessDroneBay:()=>({success:true}),
    countHangar:(_,station,id)=>count(station,4,id),
    listHangar:(_,station,id)=>at(station,4,id),
    loadToDroneBay:(_,id,n)=>move(id,n,session.shipID,87),
    loadToCargo:(_,id,n)=>f.noRoom ? {success:false,message:"full"} :
      move(id,Math.min(n,f.moveLimit??n),session.shipID,5),
    getCargoBayFree:()=>f.noRoom?0:300,
  });
  deps.itemStore.ITEM_FLAGS.HANGAR=4;
  Object.assign(deps.itemStore,{
    listCharacterItems:(_,opts)=>at(opts.locationID,opts.flagID,opts.typeID),
    findItemById:find,
  });
  const isModule=item=>item.categoryID===7 && item.flagID>=11;
  Object.assign(deps.liveFittingState,{
    getTypeAttributeValue:(id,key)=>key==="capacity"?types.get(id)?.capacityAttribute:null,
    getRequiredSlotFamily:id=>id===gun?"high":id===2048?"low":null,
    getSlotFlagsForFamily:name=>name==="high"?[27,28]:[11],
    isShipFittingFlag:flag=>[11,27,28].includes(flag),
    typeHasEffectName:(id,effect)=>id===gun && effect==="turretFitted",
    isChargeCompatibleWithModule:(moduleID,id)=>moduleID===gun && !!types.get(id)?.compatible,
    getLoadedChargeItems:(_,id)=>at(id).filter(i=>i.categoryID===8 && i.flagID>=27 && i.flagID<=34),
    getLoadedChargeByFlag:(_,id,flag)=>at(id,flag).find(i=>i.categoryID===8),
    getFittedModuleItems:(_,id)=>at(id).filter(isModule),
    isFittedModuleItem:isModule,
    isFittedChargeItem:item=>item.categoryID===8 && item.flagID>=27 && item.flagID<=34,
    validateFitForShip:()=>({success:true}),
    isEffectivelyOnlineModule:item=>item.online===true,
  });
  Object.assign(deps,{
    playerBotFitResources:{fitsResources:()=>true},
    fittingStore:{findFittingByID:id=>id===6?saved:null},
    itemTypeRegistry:{resolveItemByTypeID:id=>types.get(id)||{typeID:id,groupID:26,categoryID:6}},
    playerBotSpaceRuntime:{ ...deps.playerBotSpaceRuntime,getActorSession:()=>session,describeError:e=>e.message },
    playerBotProvisioningRuntime:{DEFAULT_STARTING_CAPITAL:100},
    playerBotShipReadinessRuntime:{pickable:()=>null,enabled:()=>false},
    fittingRuntime:{getShipFittingSnapshot:()=>({shipItem:find(session.shipID)})},
    weaponDogma:{
      buildWeaponModuleSnapshot:()=>({optimalRange:18000,rawShotDamage:{kinetic:1}}),
      isMissileWeaponFamily:()=>false,
    },
    playerBotRearmRuntime:{
      dryWeapons:()=>f.alwaysDry?[{typeID:gun,count:2}]:[],
      rearm:async()=>{ f.grants++; return {rearmed:false}; },
    },
    shipService:class {
      Handle_AssembleShip([[id]]) { find(id).singleton=1; }
      Handle_ActivateShip([id]) { session.shipID=id; session.shipTypeID=find(id).typeID; }
    },
    invBrokerService:class {
      Handle_GetInventoryFromId() { return null; }
      Handle_Add([itemID],_,{flag}) { move(itemID,1,session.shipID,flag); }
    },
    dogmaService:class {
      Handle_SetModuleOnline([_,itemID]) { find(itemID).online=true; }
      Handle_LoadAmmo([id,[moduleID],[stackID]]) {
        const stack=find(stackID);
        if(!stack) return;
        loadRequests.push({id,moduleID,stackID,typeID:stack.typeID});
        if(f.loadFails) return;
        move(stackID,Math.floor(types.get(gun).capacity/stack.volume),id,find(moduleID).flagID);
      }
    },
    playerBotTradeRuntime:{
      readQuote:(_,typeID)=>({success:true,bestAsk:f.books.get(typeID)?.[0]}),
      buy:(_,typeID,quantity,price)=>{
        const amount=Math.min(quantity,f.fill??quantity);
        trades.push({typeID,quantity:amount,price});
        add(typeID,amount);
        f.wallet-=amount*price;
        if(f.uncertain && typeID===ammo) return {success:false,outcomeUnknown:true,message:"unconfirmed"};
        return {success:true,bought:amount,spent:amount*price};
      },
    },
  });
  deps.walletState.getCharacterMarketTransactions=()=>trades.map(t=>({
    ...t,buyerID:bot.characterID,stationID:HQ,transactionDate:String(BigInt(Date.now()+11644473600000)*10000n),
  }));
  deps.walletState.getCharacterWalletJournal=()=>[];
  deps.playerBotFitPlanner=f.load("FitPlanner","");
  deps.playerBotCombatRangeRuntime=f.load("CombatRangeRuntime","");
  const ops=deps.playerBotOperationRuntime=f.load("OperationRuntime","");
  const plan=(data=saved.fitData)=>deps.playerBotFitPlanner.buildFitPlan({...saved,fitData:data});
  const start=(budget=200)=>ops.startSavedFitting(bot.characterName,6,{characterID:saved.ownerID},budget);
  async function step() { await ops._testing.advanceUpgrade(f.get(),bot); return f.get(); }
  async function until(done) {
    for(let n=0;n<50;n++) {
      const current=f.get();
      if (done(current) || current.status!=="active") return current;
      await step();
    }
    throw Error("non-terminating fit");
  }
  return Object.assign(f,{bot,session,hull,types,plan,ops,saved,add,count,oldShip,loaded,cargo,
    start,step,until,trades,loadRequests,items:list});
}

test("Saved destroyer fit uses registry capacity when the dogma attribute is null", () => {
  const f=shop();
  assert.equal(f.hull.capacity,350);
  assert.equal(f.hull.capacityAttribute,null);
  const {plan}=f.plan();
  assert.deepEqual(plan.cargoPlan,[required(100)]);
  assert.deepEqual(plan.moduleTypeIDs,[2048,gun,gun]);
  assert.deepEqual(plan.droneTypeIDs,[2456,2456]);
});

test("Saved destroyer fit actual order, purchase state machine and weapon loader account for the exact 100 units", async () => {
  const f=shop();
  const result=f.start();
  assert.ok(result.success,result.message);
  assert.equal(result.operation.marketStationID,HQ);
  const last=await f.until(op=>op.status==="completed");
  assert.equal(last.status,"completed",last.lastError);
  assert.notEqual(f.oldShip,f.session.shipID);
  assert.equal(f.trades.filter(t=>t.typeID===ammo).length,1);
  assert.equal(last.spent,106);
  assert.equal(f.wallet,394);
  assert.equal(f.cargo(),0);
  assert.equal(f.loaded().reduce((n,r)=>n+r.quantity,0),100);
  assert.equal(f.loadRequests.length,1);
});


test("dogma takes precedence, explicit zero stays zero and invalid capacities are never unlimited", () => {
  const f=shop();
  for (const capacity of [0,-1,Infinity,NaN]) {
    f.hull.capacityAttribute=capacity;
    assert.deepEqual(f.plan().plan.cargoPlan,[]);
  }
  f.hull.capacityAttribute=.025;
  assert.deepEqual(f.plan().plan.cargoPlan,[required(10)]);
  f.hull.capacityAttribute=undefined;
  f.hull.capacity=.01;
  assert.deepEqual(f.plan().plan.cargoPlan,[required(4)]);
  f.hull.capacity=0;
  assert.deepEqual(f.plan().plan.cargoPlan,[]);
});

test("loaded-slot and cargo entries share one volume cap and repeated charge IDs combine", () => {
  const f=shop();
  f.hull.capacity=.25;
  const data=[...rows.slice(0,4),[ammo,27,40],[ammo,5,30],[222,5,60],[ammo,5,10]];
  assert.deepEqual(f.plan(data).plan.cargoPlan,[required(70),{typeID:222,quantity:30,ammunition:true}]);
  f.hull.capacity=99999;
  assert.equal(f.plan([[ammo,5,1000001]]).success,false);
  f.types.get(ammo).volume=0;
  assert.deepEqual(f.plan().plan.cargoPlan,[]);
});

test("unrelated charges remain utility cargo, not weapon ammunition", () => {
  const f=shop();
  f.types.set(987,{typeID:987,categoryID:8,groupID:394,volume:.01});
  const data=[...rows.slice(0,4),[211,5,2],[987,5,1],[2048,5,2]];
  assert.deepEqual(f.plan(data).plan.cargoPlan,[{typeID:211,quantity:2}]);
  assert.deepEqual(f.plan([[ammo,5,10]]).plan.cargoPlan,[{typeID:ammo,quantity:10}]);
});

test("a shortage of one round or an insufficient operator ceiling disables the new local preference", () => {
  for(const [stock,budget,expected] of [[100,106,HQ],[99,200,HUB],[100,105.99,HUB]]) {
    const f=shop();
    f.books.set(ammo,[offer(HQ,stock,1)]);
    const result=f.start(budget);
    assert.equal(result.operation.marketStationID,expected);
    assert.equal(result.operation.maxSpend,budget);
    assert.equal(f.trades.length,0);
  }
});

test("old ship cargo stays on the old ship, and only destination hangar stock reduces the live order", async () => {
  const f=shop();
  f.hull.capacityAttribute=350;
  f.add(ammo,100,f.oldShip,5);
  f.add(ammo,10);
  f.fill=35;
  assert.ok(f.start().success);
  const last=await f.until(op=>op.status==="completed");
  assert.equal(last.status,"completed",last.lastError);
  assert.equal(f.count(f.oldShip,5,ammo),100);
  assert.deepEqual(f.trades.filter(t=>t.typeID===ammo).map(t=>t.quantity),[35,35,20]);
  assert.equal(last.spent,96);
});

test("a fit retry counts matching ammunition already loaded in a gun and only moves the remainder", async () => {
  const f=shop();
  f.hull.capacityAttribute=350;
  assert.ok(f.start().success);
  const staged=await f.until(op=>op.stage==="fit");
  assert.equal(staged.stage,"fit");
  // An earlier attempt has already loaded 40 units. A full spare
  // hangar stack must not cause those 40 to be counted twice.
  f.add(ammo,40,staged.newShipID,27);
  f.loadFails=true;
  const last=await f.step();
  assert.equal(last.status,"completed",last.lastError);
  assert.equal(f.cargo(),60);
  assert.equal(f.count(HQ,4,ammo),40);
  assert.equal(f.count(staged.newShipID,27,ammo),40);
  assert.equal(f.trades.filter(t=>t.typeID===ammo).length,1);
});

test("a full hold or a partial cargo move cannot be reported as a successful exact fitting", async () => {
  for(const change of [{noRoom:true},{moveLimit:30}]) {
    const f=shop();
    f.hull.capacityAttribute=350;
    assert.ok(f.start().success);
    await f.until(op=>op.stage==="fit");
    Object.assign(f,change);
    const pending=await f.step();
    assert.ok(["holding","blocked"].includes(pending.status),pending.status);
    assert.equal(f.cargo()+f.count(HQ,4,ammo),100);
    f.noRoom=false;
    f.moveLimit=100;
    const count=f.trades.length;
    const completed=await f.step();
    assert.equal(completed.status,"completed",completed.lastError);
    assert.equal(f.trades.length,count);
  }
});

test("a pending ammo trade can be confirmed from receipts without another purchase", async () => {
  const f=shop();
  f.hull.capacityAttribute=350;
  f.uncertain=true;
  assert.ok(f.start().success);
  const review=await f.until(op=>op.status==="review");
  assert.equal(review.pending.typeID,ammo);
  assert.equal(review.spent,6);
  assert.equal(f.ops.reconcilePendingUpgradePurchases().confirmedPurchases,1);
  assert.equal(f.ops.reconcilePendingUpgradePurchases().confirmedPurchases,0);
  const op=await f.until(row=>row.status==="completed");
  assert.equal(op.status,"completed",op.lastError);
  assert.equal(op.spent,106);
  assert.equal(f.trades.filter(t=>t.typeID===ammo).length,1);
});

test("explicit weapon ammo prevents independent rearm, while no-ammo fits retain it", async () => {
  for(const specified of [true,false]) {
    const f=shop();
    f.hull.capacityAttribute=350;
    if(!specified) f.saved.fitData.pop();
    f.alwaysDry=true;
    f.loadFails=true;
    assert.ok(f.start().success);
    const op=await f.until(row=>row.status==="completed");
    assert.equal(op.status,"completed",op.lastError);
    assert.equal(f.grants,specified?0:1);
    assert.equal(f.cargo(),specified?100:0);
    assert.equal(f.trades.filter(t=>t.typeID===ammo).length,specified?1:0);
  }
});

test("a ship swap between boarding and fitting cannot direct ammo into another hull", async () => {
  const f=shop();
  f.hull.capacityAttribute=350;
  assert.ok(f.start().success);
  const staged=await f.until(op=>op.stage==="fit");
  assert.notEqual(staged.newShipID,f.oldShip);
  f.session.shipID=f.oldShip;
  const result=await f.step();
  assert.ok(["holding","blocked"].includes(result.status),result.status);
  assert.equal(f.count(HQ,4,ammo),100);
  assert.equal(f.cargo(),0);
  assert.equal(f.trades.filter(t=>t.typeID===ammo).length,1);
});
