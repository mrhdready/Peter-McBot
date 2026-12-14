const {test} = require('node:test')
const assert = require('node:assert/strict')
const {mkdtempSync, rmSync, readFileSync, writeFileSync} = require('node:fs')
const {tmpdir} = require('node:os')
const path = require('node:path')
const {Breeder} = require('../dist/breeding.js')
const {WorldState} = require('../dist/state.js')
const {Navigator} = require('../dist/navigation.js')
const {Terrain} = require('../dist/terrain.js')
const {applyMetadata} = require('../dist/entities.js')

const itemNames = ['wheat', 'iron_sword', 'leather', 'beef', 'wheat_seeds', 'beetroot_seeds', 'melon_seeds', 'pumpkin_seeds', 'pitcher_pod', 'torchflower_seeds', 'carrot', 'beetroot', 'potato', 'porkchop', 'cooked_porkchop', 'chicken', 'cooked_chicken', 'feather', 'egg', 'brown_egg', 'blue_egg', 'mutton', 'cooked_mutton', 'wool', ...['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'].map(c => c + '_wool')]
const itemId = name => itemNames.indexOf(name) + 1
const animalSettings = (enabled = ['cow'], minimum = 4) => Object.fromEntries(['cow', 'chicken', 'pig', 'sheep'].map(species => [species, {enabled:enabled.includes(species), minimum}]))
const raw = (id, amount = 1) => ({...require('../dist/inventory.js').EMPTY_ITEM,network_id:id,count:amount,metadata:0,has_stack_id:true,stack_id:id+20})
function setup (t, options = {}) {
  let now = 1000, feeds = 0, babyId = 100, revision = 0
  let gateOpen = false, bound = 3
  const offset=options.offset??{x:0,z:0}, floorY=options.floorY??1
  const feedCounts = new Map()
  const state = new WorldState()
  Object.defineProperty(state, 'worldRevision', {get:()=>revision})
  state.status = 'spawned'; state.dimension = 0; state.position = {x:offset.x+.5,y:floorY+1.62,z:offset.z+.5}
  const collision = (x,y,z) => {
    x-=offset.x;z-=offset.z;y-=floorY-1
    if (y===0) return {boxes:[[0,0,0,1,1,1]],support:true}
    if ((x===-2||x===bound||z===-2||z===bound)&&x>=-2&&x<=bound&&z>=-2&&z<=bound&&y===1&&!(gateOpen&&x===bound&&z===1)) return {boxes:[[0,0,0,1,1.5,1]],support:false}
    return {boxes:[],support:false}
  }
  state.collisionAt=collision
  state.terrain=new Terrain(collision); state.planningTerrain=state.terrain
  state.inventory.setRegistry(itemNames.map((name,i)=>({name:'minecraft:'+name,runtime_id:i+1})))
  const content=options.content??Array(36).fill({network_id:0}); if(!options.content)content[0]=raw(1,options.wheat??64)
  if(options.sword)content[1]=raw(2)
  state.inventory.setContent(content)
  state.searchBlocks=async()=>({hits:options.chests??[],outcome:'complete'})
  const sent=[], attacks=[], fed=[], chestVisits=[], walks=[], pickups=[]
  const pickupInputs=new Map()
  const pending=[]
  const births=[]
  const navigator=new Navigator(state)
  let breeder
  function cow (id, opts={}) {
    const type=opts.type??'cow'
    const entity={uniqueId:type+'-'+id,type,position:{x:offset.x+1.5,y:floorY,z:offset.z+.5},yaw:0,headYaw:0,pitch:0,living:true,name:opts.name??'',flags:new Set(),health:10}
    applyMetadata(entity,[{key:'flags',value:{baby:!!opts.baby,leashed:!!opts.leashed}}])
    if(opts.position)entity.position={...opts.position}
    if(opts.unknown)entity.flagsKnown=false
    state.entities.set(String(id),entity);return entity
  }
  const send=(name,packet)=>{
    sent.push([name,packet])
    if(name==='player_auth_input'&&options.pickupAfter){
      for(const [id,drop]of state.items){
        if(Math.hypot(packet.position.x-drop.position.x,packet.position.y-1.62-drop.position.y,packet.position.z-drop.position.z)>.8)continue
        const n=(pickupInputs.get(id)??0)+1;pickupInputs.set(id,n)
        if(n<options.pickupAfter||walks.length<(options.pickupAfterWalks??0))continue
        const slots=state.inventory.slotList(), existing=slots.findIndex(s=>s?.name===drop.name), slot=existing>=0?existing:slots.findIndex(s=>s===null)
        if(slot<0)continue
        const networkId=itemId(drop.name.replace('minecraft:',''))
        state.inventory.setSlot(slot,raw(networkId,(slots[slot]?.count??0)+drop.count))
        state.items.delete(id);pickups.push(id)
      }
    }
    if(name==='interact'&&!options.ignoreOpen)pending.push(()=>breeder.inventoryOpened(0,'inventory'))
    if(name==='item_stack_request')for(const request of packet.requests)pending.push(()=>{
      const action=request.actions[0], a=action.source.slot, b=action.destination.slot
      const slots=state.inventory.slotList(), ac=action.type_id==='swap'?(slots[b]?.count??0):slots[a].count-action.count, bc=action.type_id==='swap'?slots[a].count:(slots[b]?.count??0)+action.count
      state.inventory.response([{request_id:request.request_id,status:options.rejectMove?'error':'ok',containers:[{slot_type:{container_id:'hotbar_and_inventory'},slots:[{slot:a,count:ac,item_stack_id:1000+a},{slot:b,count:bc,item_stack_id:1000+b}]}]}])
    })
    if(name!=='inventory_transaction'||packet.transaction.transaction_type!=='item_use_on_entity')return
    const data=packet.transaction.transaction_data
    const id=String(data.entity_runtime_id), e=state.entities.get(id)
    assert.ok(e)
    if(data.action_type==='interact'){
      fed.push(id)
      if(options.rejectFeeding)return
      assert.equal(e.flags.has('baby'),false,'never feed calves to accelerate growth')
      feeds++;feedCounts.set(e.type,(feedCounts.get(e.type)??0)+1);e.flags.add('inlove');breeder.entityEvent(id,'in_love_particles')
      const slots=state.inventory.slotList();state.inventory.setSlot(data.hotbar_slot,raw(itemId(slots[data.hotbar_slot].name.replace('minecraft:','')),slots[data.hotbar_slot].count-1))
      if(feedCounts.get(e.type)%2===0&&!options.noBirths){
        if(options.delayedBirths)births.push({at:now+8000,spawn:()=>cow(babyId++,{baby:true,type:e.type})})
        else cow(babyId++,{baby:true,type:e.type})
      }
    }else{
      attacks.push({id,held:data.held_item.network_id})
      if(options.beforeAttack)options.beforeAttack(e,breeder)
      if(options.ignoreAttack)return
      breeder.entityEvent(id,'death_animation')
      if(options.breakSword)state.inventory.setSlot(data.hotbar_slot,{network_id:0})
    }
  }
  breeder=new Breeder({state,get storage(){return options.storage},reach:64,navigator,now:()=>now,entityId:()=>10n,publish:()=>{},activate:()=>{},
    enqueue:command=>{walks.push(command);pending.push(()=>{options.onWalk?.(command,state,walks.length);state.position={x:command.x+.5,y:command.y+1.62,z:command.z+.5};breeder.navigationEnded(command.origin.job.token,options.walkStatus?.(command)??'arrived')});return true},
    stopNavigation:()=>{},cancelChest:()=>{},
    useChest:async(chest,planner)=>{chestVisits.push(chest);return options.useChest?options.useChest(state,planner):{opened:true,moved:0,stop:'source_empty',size:27}}
  })
  const tick=async(ms=50)=>{now+=ms;for(const job of births)if(job.at<=now){job.at=Infinity;job.spawn()}for(const f of pending.splice(0))f();breeder.prepare();breeder.step(send);await new Promise(r=>setImmediate(r))}
  const run=async(done,max=2500)=>{for(let i=0;i<max&&!done();i++)await tick();assert.ok(done(),JSON.stringify(breeder.status()))}
  const select=async()=>{const promise=breeder.inspect();await run(()=>!breeder.scan);const preview=await promise;breeder.confirm(preview.id);return preview}
  t.after(()=>breeder.disconnected())
  return {state,breeder,cow,tick,run,select,attacks,fed,sent,chestVisits,walks,pickups,openGate:()=>{gateOpen=true;revision++},expandPen:()=>{bound=5;revision++},changeWorld:()=>revision++,now:()=>now}
}

const drop=(f,id,position={x:1.5,y:1.2,z:.5},name='minecraft:beef')=>f.state.items.set(id,{uniqueId:'item-'+id,name,count:2,position:{...position}})
async function firstCollection (f) {
  await f.select();f.breeder.start()
  await f.run(()=>f.walks.length>0&&!f.breeder.running)
}

test('pickup approaches both drops at the negative coordinates from the live breeder log',async t=>{
  const f=setup(t,{offset:{x:-63,z:-184},floorY:64,pickupAfter:8})
  f.state.position={x:-63.64728546142578,y:65.62001037597656,z:-183.53466796875}
  f.state.navigation.message='Ziel laut Client-Prognose erreicht.'
  drop(f,'60809',{x:-61.125,y:64.125,z:-183.125})
  f.state.items.get('60809').count=1
  drop(f,'60816',{x:-61.39335632324219,y:64.125,z:-181.875})
  await firstCollection(f)
  assert.deepEqual(new Set(f.pickups),new Set(['60809','60816']))
  assert.equal(f.state.items.size,0)
  assert.equal(f.state.inventory.items().find(s=>s.name==='minecraft:beef').count,3)
  assert.ok(f.walks.every(w=>w.x<0&&w.z<0))
})

test('pickup finds block centres in every positive and negative coordinate quadrant',async t=>{
  for(const offset of [{x:64,z:184},{x:-64,z:184},{x:64,z:-184},{x:-64,z:-184}]){
    const f=setup(t,{offset,pickupAfter:8})
    drop(f,'beef',{x:offset.x+1.5,y:1.2,z:offset.z+.5})
    await firstCollection(f)
    assert.deepEqual(f.pickups,['beef'],JSON.stringify(offset))
  }
})

test('breeder approaches distant cows at negative coordinates before feeding',async t=>{
  const offset={x:-64,z:-184}, f=setup(t,{offset,floorY:64,wheat:2})
  f.state.position={x:offset.x-.75,y:65.62,z:offset.z+.5}
  for(const id of [1,2])f.cow(id,{leashed:true,position:{x:offset.x+2.5,y:64,z:offset.z+.5}})
  await f.select();f.breeder.start();await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.fed.length,2);assert.ok(f.walks.length>0)
  assert.equal(f.breeder.status().calves,1)
})

test('breeder reaches a wheat chest inside an enclosure at negative coordinates',async t=>{
  const chest={x:-63,y:63,z:-183}
  const f=setup(t,{offset:{x:-64,z:-184},floorY:64,wheat:0,chests:[chest],useChest:async(state,planner)=>{
    const step=planner(state.inventory,{slots:[{name:'minecraft:wheat',count:2,stackId:99,raw:raw(1,2)}]},0)
    assert.equal(step.move.name,'minecraft:wheat')
    state.inventory.setSlot(step.move.to.slot,raw(1,step.move.count))
    return {opened:true,moved:step.move.count,stop:'done',size:27}
  }})
  f.cow(1);f.cow(2)
  await f.select();f.breeder.start();await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.deepEqual(f.chestVisits,[chest]);assert.equal(f.fed.length,2)
})

test('breeder keeps sending player inputs until the server confirms ground loot pickup',async t=>{
  const f=setup(t,{pickupAfter:8})
  drop(f,'beef');drop(f,'leather',{x:2.5,y:1.2,z:1.5},'minecraft:leather')
  await firstCollection(f)
  assert.deepEqual(new Set(f.pickups),new Set(['beef','leather']))
  assert.equal(f.state.items.size,0)
  assert.equal(f.state.inventory.items().find(s=>s.name==='minecraft:beef').count,2)
})

test('breeder retries an unconfirmed pickup during the same round',async t=>{
  const f=setup(t,{pickupAfter:8,pickupAfterWalks:2})
  drop(f,'beef');await firstCollection(f)
  assert.deepEqual(f.pickups,['beef']);assert.ok(f.walks.length>=2)
})

test('breeder follows a drop that changes columns during its approach',async t=>{
  const f=setup(t,{pickupAfter:8,onWalk:(_,state,n)=>{if(n===1)state.items.get('beef').position={x:2.5,y:1.2,z:1.5}}})
  drop(f,'beef');await firstCollection(f)
  assert.deepEqual(f.pickups,['beef'])
  assert.ok(f.walks.some(w=>w.x===2&&w.z===1),'retargets the current drop location')
})

test('breeder tries a nearby safe pickup position when the drop column is unreachable',async t=>{
  const f=setup(t,{pickupAfter:8,walkStatus:c=>c.x===1&&c.z===0?'error':'arrived'})
  // Near the edge of its block, this drop is also in pickup reach of the adjacent block centre.
  drop(f,'beef',{x:1.95,y:1.2,z:.5});await firstCollection(f)
  assert.deepEqual(f.pickups,['beef'])
  assert.ok(f.walks.some(w=>w.x===2&&w.z===0))
})

test('breeder bounds failed pickup attempts and leaves unconfirmed and outside loot tracked',async t=>{
  const f=setup(t,{pickupAfter:Infinity})
  drop(f,'beef');drop(f,'outside',{x:5.5,y:1.2,z:.5})
  await firstCollection(f)
  assert.equal(f.pickups.length,0);assert.equal(f.state.items.size,2)
  assert.ok(f.walks.length<=3)
  assert.ok(f.walks.every(w=>w.x<3&&w.z<3))
})

test('stopping during a pickup wait cancels further input packets and retries',async t=>{
  const f=setup(t,{pickupAfter:Infinity})
  drop(f,'beef');await f.select();f.breeder.start()
  await f.run(()=>f.sent.some(([name])=>name==='player_auth_input'))
  const inputs=f.sent.filter(([name])=>name==='player_auth_input').length, walks=f.walks.length
  f.breeder.off()
  for(let i=0;i<100;i++)await f.tick()
  assert.equal(f.sent.filter(([name])=>name==='player_auth_input').length,inputs)
  assert.equal(f.walks.length,walks);assert.equal(f.state.items.size,1)
})

test('a replaced runtime ID does not make collection follow a different item outside the enclosure',async t=>{
  const f=setup(t,{pickupAfter:8,onWalk:(_,state,n)=>{
    if(n===1)state.items.set('beef',{uniqueId:'replacement',name:'minecraft:beef',count:3,position:{x:5.5,y:1.2,z:.5}})
  }})
  drop(f,'beef');await firstCollection(f)
  assert.equal(f.walks.length,1);assert.equal(f.pickups.length,0)
  assert.equal(f.state.items.get('beef').uniqueId,'replacement')
})

test('eight cows produce four calves before all eight adults are slaughtered',async t=>{
  const f=setup(t,{sword:true})
  for(let i=1;i<=8;i++)f.cow(i)
  const before={...f.state.position};await f.select();assert.deepEqual(f.state.position,before)
  assert.equal(f.breeder.start(),null)
  await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.fed.length,8);assert.equal(f.attacks.length,8)
  assert.ok(f.attacks.every(a=>a.held===2))
  assert.equal(f.breeder.status().counted,4);assert.equal(f.breeder.status().calves,4)
  assert.ok(f.sent.findIndex(([n,p])=>n==='inventory_transaction'&&p.transaction.transaction_data.action_type==='attack')>f.sent.map(([n,p])=>n==='inventory_transaction'&&p.transaction.transaction_data.action_type==='interact').lastIndexOf(true))
  for(const [,e] of f.state.entities)if(e.flags.has('baby')){e.flags.delete('baby');e.flags.delete('inlove')}
  await f.tick(300001)
  await f.run(()=>f.fed.length===12)
  assert.ok(f.fed.some(id=>Number(id)>=100),'grown calves become breeding adults')
})

test('calves and kills of a round cancelled by a block update are reported with the next completed round',async t=>{
  let f
  f=setup(t,{sword:true,beforeAttack:()=>{if(f.attacks.length===2)f.changeWorld()}})
  for(let i=1;i<=8;i++)f.cow(i)
  await f.select();f.breeder.start()
  await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.attacks.length,8)
  assert.equal(f.breeder.status().lastSummary,'4 Kälber bestätigt, 8 Erwachsene geschlachtet.')
})

test('named and leashed adults breed but never count or become slaughter targets',async t=>{
  const f=setup(t)
  f.cow(1,{name:'Berta'});f.cow(2,{leashed:true});f.cow(3);f.cow(4)
  await f.select();f.breeder.configure(2);f.breeder.start()
  await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.deepEqual(new Set(f.fed),new Set(['1','2','3','4']))
  assert.deepEqual(new Set(f.attacks.map(a=>a.id)),new Set(['3','4']))
  assert.ok(f.attacks.every(a=>a.held===0),'bare hand fallback')
  assert.equal(f.breeder.status().counted,2);assert.equal(f.breeder.status().protected,2)
})

test('slaughter waits for the last paired cows to produce their delayed calves',async t=>{
  const f=setup(t,{delayedBirths:true,beforeAttack:()=>assert.equal([...f.state.entities.values()].filter(e=>e.flags.has('baby')).length,4)})
  for(let i=1;i<=8;i++)f.cow(i)
  await f.select();f.breeder.start();await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.attacks.length,8);assert.equal(f.breeder.status().calves,4)
})

test('six leashed cows and sixteen wheat produce eight calves that are culled as they mature without new wheat',async t=>{
  const f=setup(t,{wheat:16,sword:true})
  for(let i=1;i<=6;i++)f.cow(i,{leashed:true})
  await f.select();f.breeder.start()
  for(const calves of [3,6,8]){
    await f.run(()=>f.breeder.status().calves===calves&&!f.breeder.running)
    assert.equal(f.attacks.length,0)
    if(calves!==8){
      for(let i=1;i<=6;i++)f.state.entities.get(String(i)).flags.delete('inlove')
      await f.tick(300001)
    }
  }
  assert.equal(f.fed.length,16)
  assert.equal(f.state.inventory.items().find(item=>item.name==='minecraft:wheat'),undefined)
  // An unrelated block update must revalidate the enclosure without forgetting the already confirmed births.
  f.changeWorld();await f.run(()=>f.breeder.status().enclosure==='closed')
  for(let i=100;i<103;i++)f.state.entities.get(String(i)).flags.delete('baby')
  await f.run(()=>f.attacks.length===3&&!f.breeder.running)
  assert.equal(f.breeder.status().counted,5);assert.equal(f.breeder.status().calves,5)
  for(let i=103;i<106;i++)f.state.entities.get(String(i)).flags.delete('baby')
  await f.run(()=>f.attacks.length===4&&!f.breeder.running)
  for(let i=106;i<108;i++)f.state.entities.get(String(i)).flags.delete('baby')
  for(let i=0;i<500;i++)await f.tick()
  assert.equal(f.attacks.length,4);assert.equal(f.breeder.status().counted,4)
  assert.equal(f.breeder.status().calves,0);assert.equal(f.breeder.status().protected,6)
  assert.ok(f.attacks.every(hit=>Number(hit.id)>=100),'leashed parents remain protected')
})

test('stopping and restarting still reduces existing adult surplus without a fresh birth or wheat',async t=>{
  const f=setup(t,{wheat:6,sword:true})
  for(let i=1;i<=6;i++)f.cow(i,{leashed:true})
  await f.select();f.breeder.configure(2);f.breeder.start()
  await f.run(()=>f.breeder.status().calves===3&&!f.breeder.running)
  f.breeder.off();f.breeder.start()
  for(let i=100;i<103;i++)f.state.entities.get(String(i)).flags.delete('baby')
  await f.run(()=>f.attacks.length===1&&!f.breeder.running)
  assert.equal(f.breeder.status().counted,2)
})

test('existing adult surplus is reduced without wheat from startup while protected animals are excluded',async t=>{
  const f=setup(t,{wheat:0,sword:true})
  for(let i=1;i<=8;i++)f.cow(i)
  f.cow(20,{leashed:true});f.cow(21,{name:'Berta'})
  await f.select();f.breeder.start()
  await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.fed.length,0);assert.equal(f.attacks.length,4)
  assert.equal(f.breeder.status().counted,4);assert.equal(f.breeder.status().protected,2)
  assert.ok(f.attacks.every(hit=>Number(hit.id)<=8))
})

test('with only one adult and no wheat the breeder counts calves but only slaughters the adult surplus',async t=>{
  const f=setup(t,{wheat:0})
  f.cow(1);for(let i=2;i<=5;i++)f.cow(i,{baby:true})
  await f.select();f.breeder.start()
  await f.run(()=>f.attacks.length===1&&!f.breeder.running)
  for(let i=0;i<500;i++)await f.tick()
  assert.equal(f.fed.length,0);assert.deepEqual(f.attacks.map(a=>a.id),['1'])
  assert.equal(f.breeder.status().counted,4);assert.equal(f.breeder.status().calves,4)
})

test('temporarily unavailable breeding does not block adult surplus reduction',async t=>{
  const f=setup(t,{wheat:16})
  for(let i=1;i<=8;i++)f.cow(i).flags.add('inlove')
  await f.select();f.breeder.start()
  await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.fed.length,0);assert.equal(f.attacks.length,4)
  assert.equal(f.breeder.status().counted,4)
})

test('when no birth is confirmed the breeder still reduces surplus after attempting all pairs first',async t=>{
  const f=setup(t,{noBirths:true})
  for(let i=1;i<=8;i++)f.cow(i)
  await f.select();f.breeder.start()
  await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.fed.length,8);assert.equal(f.attacks.length,4)
  assert.equal(f.breeder.status().counted,4)
  const events=f.sent.filter(([name])=>name==='inventory_transaction').map(([,p])=>p.transaction.transaction_data.action_type)
  assert.ok(events.indexOf('attack')>events.lastIndexOf('interact'))
})

test('rejected feeding does not block reduction of pre-existing adult surplus',async t=>{
  const f=setup(t,{rejectFeeding:true})
  for(let i=1;i<=6;i++)f.cow(i)
  await f.select();f.breeder.start()
  await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.fed.length,6);assert.equal(f.attacks.length,2)
  assert.equal(f.breeder.status().counted,4)
})

test('unknown animal metadata cannot inflate the count or authorize attacks',async t=>{
  const f=setup(t)
  f.cow(1);f.cow(2);for(let i=3;i<=10;i++)f.cow(i,{unknown:true})
  await f.select();f.breeder.start()
  await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.breeder.status().counted,3);assert.equal(f.attacks.length,0)
})

test('opening a gate cancels attacks and a chat pause cannot bypass the open boundary',async t=>{
  const f=setup(t,{ignoreAttack:true})
  for(let i=1;i<=8;i++)f.cow(i)
  await f.select();f.breeder.start();await f.run(()=>f.attacks.length===1)
  f.openGate();await f.tick();const hits=f.attacks.length
  for(let i=0;i<100;i++)await f.tick()
  assert.equal(f.attacks.length,hits)
  assert.match(f.breeder.status().activity,/Pausiert|Prüft/)
  f.breeder.suspend('command');await f.tick(60001);f.breeder.resume('command');await f.tick()
  assert.equal(f.attacks.length,hits)
})

test('protection added between hits takes effect immediately',async t=>{
  const f=setup(t,{ignoreAttack:true})
  for(let i=1;i<=4;i++)f.cow(i)
  await f.select();f.breeder.start();await f.run(()=>f.attacks.length===1)
  const id=f.attacks[0].id;f.state.entities.get(id).name='Jetzt geschützt'
  for(let i=0;i<100;i++)await f.tick()
  assert.equal(f.attacks.filter(a=>a.id===id).length,1)
})

test('a larger closed enclosure requires a new confirmation instead of claiming neighbouring animals',async t=>{
  const f=setup(t,{ignoreAttack:true})
  for(let i=1;i<=6;i++)f.cow(i)
  f.cow(20,{position:{x:4.5,y:1,z:.5}})
  await f.select();f.breeder.start();await f.run(()=>f.attacks.length===1)
  f.expandPen();await f.run(()=>f.breeder.status().activity.includes('Gehegeform verändert'))
  for(let i=0;i<100;i++)await f.tick()
  assert.equal(f.attacks.length,1)
})

test('a broken sword falls back to empty hand on the next adult',async t=>{
  const f=setup(t,{sword:true,breakSword:true})
  for(let i=1;i<=4;i++)f.cow(i)
  await f.select();f.breeder.start();await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.deepEqual(f.attacks.map(a=>a.held),[2,0])
})

test('settings persist per world; restart stays off and old previews are rejected',async t=>{
  const f=setup(t)
  const root=mkdtempSync(path.join(tmpdir(),'mc-breeder-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=path.join(root,'settings.json');f.breeder.loadSettings(file)
  f.breeder.configure(6);assert.equal(JSON.parse(readFileSync(file,'utf8')).minimum,6)
  await f.select()
  const other=setup(t);other.breeder.loadSettings(file)
  assert.equal(other.breeder.status().enabled,false);assert.equal(other.breeder.status().minimum,6);assert.ok(other.breeder.status().anchor)
  for(const n of [null,1,1.5,'4',NaN,10001])assert.throws(()=>f.breeder.configure(n))
  const pending=f.breeder.inspect();await f.run(()=>!f.breeder.scan);const preview=await pending
  f.changeWorld();assert.throws(()=>f.breeder.confirm(preview.id),/veraltet/)
})

test('wheat in the main inventory is swapped into a full hotbar without discarding its contents',async t=>{
  const content=Array.from({length:36},(_,i)=>i<9?raw(3,64):{network_id:0});content[35]=raw(1,8)
  const f=setup(t,{content})
  for(let i=1;i<=4;i++)f.cow(i)
  await f.select();f.breeder.start();await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.state.inventory.slotList()[35].name,'minecraft:leather')
  assert.equal(f.state.inventory.slotList()[35].count,64)
  assert.equal(f.fed.length,4);assert.equal(f.attacks.length,2)
  const serializer=require('bedrock-protocol/src/transforms/serializer').createSerializer('1.26.60')
  for(const [name,params]of f.sent)assert.ok(serializer.createPacketBuffer({name,params}).length>0,name)
  assert.ok(f.sent.filter(([name])=>name==='inventory_transaction').every(([,p])=>Math.abs(p.transaction.transaction_data.click_pos.y-.7)<.001))
})

test('rejected hotbar transfers and late inventory windows cannot feed or attack',async t=>{
  for(const options of [{rejectMove:true},{ignoreOpen:true}]){
    const content=Array(36).fill({network_id:0});content[35]=raw(1,8)
    const f=setup(t,{content,...options});f.cow(1);f.cow(2)
    await f.select();f.breeder.start();await f.run(()=>f.breeder.status().activity.includes('Kein Nachwuchs'))
    assert.equal(f.fed.length,0);assert.equal(f.attacks.length,0)
    if(options.ignoreOpen){
      f.breeder.inventoryOpened(0,'inventory');await f.tick()
      assert.ok(f.sent.some(([name])=>name==='container_close'))
    }
  }
})

test('a full inventory without chest space pauses slaughter after breeding',async t=>{
  const content=Array.from({length:36},()=>raw(3,64));content[0]=raw(1,64);content[1]=raw(2)
  const f=setup(t,{content})
  for(let i=1;i<=6;i++)f.cow(i)
  await f.select();f.breeder.start();await f.run(()=>f.breeder.status().activity.includes('Inventar voll'))
  assert.equal(f.attacks.length,0);assert.equal(f.fed.length,6)
})

test('only wheat is withdrawn, and chests outside the enclosure are excluded',async t=>{
  const chestSlots=[{name:'minecraft:leather',count:64,stackId:8,raw:raw(3,64)},{name:'minecraft:wheat',count:16,stackId:9,raw:raw(1,16)}]
  const f=setup(t,{wheat:0,chests:[{x:10,y:0,z:0},{x:1,y:0,z:1}],useChest:async(state,planner)=>{
    let moved=0
    for(let i=0;i<10;i++){
      const step=planner(state.inventory,{slots:chestSlots},moved)
      if(!step.move)break
      assert.equal(step.move.name,'minecraft:wheat');assert.equal(step.move.from.container,'container')
      state.inventory.setSlot(step.move.to.slot,raw(1,step.move.count));chestSlots[step.move.from.slot].count-=step.move.count;moved+=step.move.count
    }
    return {opened:true,moved,stop:'done',size:27}
  }})
  f.cow(1);f.cow(2)
  await f.select();f.breeder.start();await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.deepEqual(f.chestVisits,[{x:1,y:0,z:1}]);assert.equal(f.fed.length,2);assert.equal(chestSlots[0].count,64)
})

test('disconnect and sleep cancel the round before another attack',async t=>{
  for(const mode of ['sleep','disconnect','off']){
    const f=setup(t,{ignoreAttack:true})
    for(let i=1;i<=6;i++)f.cow(i)
    await f.select();f.breeder.start();await f.run(()=>f.attacks.length===1)
    if(mode==='sleep')f.breeder.suspend('sleep')
    else if(mode==='disconnect')f.breeder.disconnected()
    else f.breeder.off()
    for(let i=0;i<30;i++)await f.tick()
    assert.equal(f.attacks.length,1)
    if(mode==='disconnect')assert.equal(f.breeder.status().enabled,false)
  }
})


for (const [species, foods] of Object.entries({chicken:['wheat_seeds','beetroot_seeds','melon_seeds','pumpkin_seeds','pitcher_pod','torchflower_seeds'],pig:['carrot','beetroot','potato'],sheep:['wheat']})) {
  test(`${species} breeds with every valid food and keeps its own minimum`, async t => {
    for (const food of foods) {
      const content=Array(36).fill({network_id:0});content[15]=raw(itemId(food),8)
      const f=setup(t,{content})
      f.breeder.configure(undefined,animalSettings([species],2))
      for(let i=1;i<=4;i++)f.cow(i,{type:species})
      f.cow(50)
      await f.select();f.breeder.start();await f.run(()=>f.breeder.status().lastSummary!==null)
      assert.equal(f.fed.length,4,food);assert.equal(f.attacks.length,4,food)
      assert.equal(f.breeder.status().animals[species].counted,2)
      assert.equal(f.breeder.status().animals[species].babies,2)
      assert.equal(f.state.entities.get('50').health,10,'disabled cow stays untouched')
    }
  })
}

test('all species share a pen while keeping separate minima and protected animals',async t=>{
  const f=setup(t,{wheat:0})
  const animals=animalSettings(['cow','chicken','pig','sheep'])
  animals.chicken.minimum=2;animals.pig.minimum=3;animals.sheep.minimum=5
  f.breeder.configure(undefined,animals)
  let id=1
  for(const type of Object.keys(animals)){
    for(let i=0;i<6;i++)f.cow(id++,{type,baby:i===5})
    f.cow(id++,{type,name:'Geschützt'});f.cow(id++,{type,leashed:true});f.cow(id++,{type,unknown:true})
  }
  const preview=await f.select()
  assert.equal(preview.animals.chicken.counted,6)
  f.breeder.start();await f.run(()=>f.attacks.length===10&&!f.breeder.running)
  for(const [type,settings] of Object.entries(animals)){
    const status=f.breeder.status().animals[type]
    assert.equal(status.counted,settings.minimum,type);assert.equal(status.babies,1,type);assert.equal(status.protected,2,type)
  }
  assert.equal(f.fed.length,0)
})

test('mixed foods can feed a pair without using another species food',async t=>{
  const content=Array(36).fill({network_id:0});content[0]=raw(itemId('carrot'));content[1]=raw(itemId('potato'));content[2]=raw(1,8)
  const f=setup(t,{content});f.cow(1,{type:'pig'});f.cow(2,{type:'pig'})
  f.breeder.configure(undefined,animalSettings(['pig']))
  await f.select();f.breeder.start();await f.run(()=>f.breeder.status().lastSummary!==null)
  assert.equal(f.fed.length,2);assert.equal(f.breeder.status().animals.pig.babies,1)
  assert.equal(f.state.inventory.slotList()[2].count,8)
})

test('new species withdraw only suitable food from reachable pen chests',async t=>{
  for(const [species,food] of [['chicken','torchflower_seeds'],['pig','beetroot'],['sheep','wheat']]){
    const slots=[{name:'minecraft:leather',count:64,stackId:8,raw:raw(3,64)},{name:'minecraft:'+food,count:4,stackId:9,raw:raw(itemId(food),4)}]
    let latePlanner
    const f=setup(t,{wheat:0,chests:[{x:1,y:0,z:1},{x:10,y:0,z:0}],useChest:async(state,planner)=>{
      latePlanner=planner
      const step=planner(state.inventory,{slots})
      if(step.move){
        assert.equal(step.move.name,'minecraft:'+food)
        state.inventory.setSlot(step.move.to.slot,raw(itemId(food),step.move.count))
        slots[1].count-=step.move.count
      }
      return {opened:true,moved:step.move?.count??0,stop:'done',size:27}
    }})
    f.breeder.configure(undefined,animalSettings([species]));f.cow(1,{type:species});f.cow(2,{type:species})
    await f.select();f.breeder.start();await f.run(()=>f.breeder.status().lastSummary!==null)
    assert.equal(f.fed.length,2,species);assert.equal(slots[0].count,64)
    assert.ok(f.chestVisits.every(c=>c.x===1))
    f.breeder.configure(undefined,animalSettings([species]))
    assert.deepEqual(latePlanner(f.state.inventory,{slots}),{stop:'done'},'cancelled chest planners cannot resume after settings change')
  }
})

test('eggs feathers meat and all wool colors are collected and offered for storage',async t=>{
  const names=itemNames.filter(name=>['porkchop','cooked_porkchop','chicken','cooked_chicken','feather','egg','brown_egg','blue_egg','mutton','cooked_mutton','wool'].includes(name)||name.endsWith('_wool'))
  const stored=new Set()
  const f=setup(t,{wheat:0,pickupAfter:2,chests:[{x:1,y:0,z:1}],useChest:async(state,planner)=>{
    const slots=Array(54).fill(null)
    for(let i=0;i<36;i++){
      const step=planner(state.inventory,{slots})
      if(!step.move)break
      assert.equal(step.move.to.container,'container')
      stored.add(step.move.name.replace('minecraft:',''))
      state.inventory.setSlot(step.move.from.slot,{network_id:0})
    }
    return {opened:true,moved:stored.size,stop:'done',size:54}
  }})
  f.breeder.configure(undefined,animalSettings(['chicken','pig','sheep']))
  for(const name of names)drop(f,name,{x:1.5,y:1.2,z:.5},'minecraft:'+name)
  drop(f,'disabled-beef',{x:-1.5,y:1.2,z:-1.5})
  await firstCollection(f)
  assert.deepEqual(stored,new Set(names));assert.ok(f.state.items.has('disabled-beef'))
})

test('animal settings survive restart, migrate old files, and reject malformed changes atomically',async t=>{
  const root=mkdtempSync(path.join(tmpdir(),'mc-breeder-species-'));t.after(()=>rmSync(root,{recursive:true,force:true}))
  const file=path.join(root,'settings.json');writeFileSync(file,JSON.stringify({anchor:null,shape:null,minimum:7}))
  const f=setup(t);f.breeder.loadSettings(file)
  assert.equal(f.breeder.status().animals.cow.minimum,7);assert.equal(f.breeder.status().animals.pig.enabled,false)
  const animals=animalSettings(['chicken','sheep'],6);animals.sheep.minimum=9
  f.breeder.configure(undefined,animals);animals.sheep.minimum=100
  const other=setup(t);other.breeder.loadSettings(file)
  assert.equal(other.breeder.status().animals.sheep.minimum,9);assert.equal(other.breeder.status().animals.chicken.enabled,true)
  assert.equal(other.breeder.status().enabled,false)
  const before=readFileSync(file,'utf8')
  for(const bad of [null,[],{}, {...animalSettings(),pig:{enabled:'yes',minimum:4}}, {...animalSettings(),sheep:{enabled:true,minimum:1}}, {...animalSettings(),wolf:{enabled:true,minimum:4}}]){
    assert.throws(()=>f.breeder.configure(undefined,bad));assert.equal(readFileSync(file,'utf8'),before)
  }
  f.breeder.configure(undefined,animalSettings([]));assert.match(f.breeder.start(),/Tierart/)
})

test('turning off a species cancels its pending attacks and preserves the other selections',async t=>{
  const f=setup(t,{wheat:0,ignoreAttack:true});for(let i=1;i<=6;i++)f.cow(i,{type:'pig'})
  f.breeder.configure(undefined,animalSettings(['pig','sheep']))
  await f.select();f.breeder.start();await f.run(()=>f.attacks.length===1)
  f.breeder.configure(undefined,animalSettings(['sheep']))
  for(let i=0;i<300;i++)await f.tick()
  assert.equal(f.attacks.length,1);assert.equal(f.breeder.status().enabled,true)
})

test('a barrel beside storage outside the enclosure accepts drops; an actual double chest across the boundary does not', async t => {
  for (const paired of [false, true]) {
    const inside = { x: 2, y: 0, z: 1 }; const outside = { x: 3, y: 0, z: 1 }
    const content = [raw(itemId('leather'), 8), ...Array(35).fill({ network_id: 0 })]
    const f = setup(t, { content, chests: [inside, outside], useChest: async (state, planner) => {
      const slots = Array(27).fill(null)
      const step = planner(state.inventory, { slots }, 0)
      assert.equal(step.move.name, 'minecraft:leather')
      state.inventory.setSlot(step.move.from.slot, { network_id: 0 })
      return { opened: true, moved: step.move.count, stop: 'source_empty', size: 27 }
    } })
    f.state.blockNameAt = (x, y, z) => y === 0 && z === 1 && (x === 2 || x === 3) ? (paired ? 'minecraft:chest' : 'minecraft:barrel') : null
    f.state.storagePairAt = p => paired && p.x === 2 ? outside : paired && p.x === 3 ? inside : null
    f.state.storagePairKnownAt = () => true
    await f.select(); f.breeder.start()
    await f.run(() => !f.breeder.running && f.breeder.status().activity.includes('erwachsene'))
    assert.deepEqual(f.chestVisits, paired ? [] : [inside])
    assert.equal(f.state.inventory.items().find(i => i.name === 'minecraft:leather')?.count ?? 0, paired ? 8 : 0)
  }
})
