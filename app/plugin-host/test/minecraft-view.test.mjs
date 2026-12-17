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
