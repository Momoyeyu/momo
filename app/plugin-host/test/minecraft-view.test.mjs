import test from 'node:test';
import assert from 'node:assert/strict';
import {createMinecraftAdapter} from '../src/minecraft-adapter.mjs';
import {planSteps, skills, validateSkill} from '../src/minecraft-skills.mjs';

test('ladder holds are explicitly bounded and cannot keep keys pressed indefinitely',()=>{
  for(const holdTicks of [8,20,60,200])
    validateSkill('navigate',{x:4,y:66,z:-15,holdTicks});
  for(const holdTicks of [0,7,201,1.25,'100'])
    assert.throws(()=>validateSkill('navigate',{x:4,y:66,z:-15,holdTicks}),/Invalid/u);
});

test('lookAt accepts exactly one concrete block or one observed entity',()=>{
  for(const args of [{entityId:12},{x:-9,y:63,z:15}]) assert.deepEqual(validateSkill('lookAt',args),args);
  for(const bad of [{},{x:2,y:1},{entityId:1,x:0,y:1,z:0},{entityId:1,slot:3},
    {entityId:'72'},{entityId:0},{entityId:2.5},{entityId:2147483648},{x:1,y:-65,z:1},
    {x:0,y:0,z:30000001},{yaw:90,pitch:0}])
    assert.throws(()=>validateSkill('lookAt',bad),/Invalid skill arguments/u);
  assert(skills.plan.parameters.properties.steps.items.properties.skill.enum.includes('lookAt'));
});

test('plan origins shift block coordinates exactly once and preserve entity IDs',()=>{
  const origin={x:-8,y:64,z:17};
  const steps=[{skill:'lookAt',args:{x:2,y:-1,z:1}},{skill:'lookAt',args:{entityId:5}}];
  const plan={origin,steps};
  const copy=structuredClone(plan);
  validateSkill('plan',plan);
  assert.deepEqual(planSteps(plan),[{skill:'lookAt',args:{x:-6,y:63,z:18}},steps[1]]);
  assert.deepEqual(plan,copy);
  assert.throws(()=>validateSkill('plan',{...plan,origin:{...origin,y:-64}}),/Invalid/u);
});

test('an old companion without lookAt never receives an invented action',async()=>{
  const methods=[];
  const adapter=createMinecraftAdapter({
    authorize:async()=>true,
    transport:{async request(command){
      methods.push(command.type);
      const packet={world:command.world,account:command.account,epoch:command.epoch};
      if(command.type==='capabilities')return {...packet,skills:['navigate'],taskProtocol:1};
      if(command.type==='stop')return {...packet,stopped:true,heldControls:0};
      throw new Error('Unsupported command was dispatched');
    }}
  });
  const perm={world:'fixture',account:'fixture-player',activityEpoch:1};
  await adapter.capabilities(perm);
  await assert.rejects(adapter.submit({taskId:'view',skill:'lookAt',args:{entityId:1}},perm),/Unsupported/u);
  assert.deepEqual(methods,['capabilities']);
  await adapter.stop();
});

test('an entity task or a plan must bind the view that supplied each runtime ID', async () => {
  const sent = [];
  const permission = {world:'fixture', account:'local'};
  let view = 0;
  const adapter = createMinecraftAdapter({
    authorize:async () => true,
    transport:{async request(command) {
      const packet={world:command.world,account:command.account,epoch:command.epoch};
      if (command.type === 'capabilities') return {...packet, skills:['lookAt','follow','plan'], taskProtocol:1,
        observationProtocol:1, entityObservationProtocol:1};
      if (command.type === 'observe') return {...packet, pixelsCaptured:false, focus:command.focus,
        entityView:++view, visibleEntities:[{entityId:7,type:view === 1?'minecraft:villager':'minecraft:cow'}],
        observedAt:Date.now()};
      if (command.type === 'stop') return {...packet,stopped:true,heldControls:0};
      sent.push(command);
      return {...packet,accepted:true};
    }},
  });
  const stare = {skill:'lookAt',args:{entityId:7}};
  const follow = {skill:'follow',args:{entityId:7,ticks:40}};
  const plan = {skill:'plan',args:{steps:[stare,follow]}};
  const submit = request => adapter.submit({taskId:'t'+sent.length,...request},permission);
  const stale = request => assert.rejects(submit(request), {code:'MINECRAFT_STALE'});
  await adapter.capabilities(permission);
  await stale(stare);
  await adapter.observe(permission,false,undefined,{focus:'entities'});
  await stale({...follow,args:{entityId:8,ticks:40}});
  await stale({...plan,entityView:0});
  await submit({...stare,entityView:1});
  await submit(plan);
  await adapter.observe(permission,false,undefined,{focus:'entities'});
  await stale({...stare,entityView:1});
  await stale({...plan,entityView:1});
  await submit({...follow,entityView:2});
  await submit({skill:'lookAt',args:{x:1,y:64,z:5}});
  assert.deepEqual(sent.map(r=>r.entityView),[1,1,2,undefined]);
  assert(sent.every(r=>!Object.hasOwn(r.args,'entityView')));
  await adapter.stop();
});

test('a companion without entity view negotiation receives the original command',async()=>{
  const perm={world:'world',account:'local'};
  let received;
  const adapter=createMinecraftAdapter({authorize:async()=>true,transport:{async request(c){
    const packet={world:c.world,account:c.account,epoch:c.epoch};
    if(c.type==='capabilities')return {...packet,skills:['lookAt'],taskProtocol:1};
    if(c.type==='stop')return {...packet,stopped:true,heldControls:0};
    received=c;
    return {...packet,accepted:true};
  }}});
  await adapter.capabilities(perm);
  await adapter.submit({taskId:'legacy',skill:'lookAt',args:{entityId:7}},perm);
  assert.equal(received.type,'submit');
  assert(!Object.hasOwn(received,'entityView'));
  await adapter.stop();
});
