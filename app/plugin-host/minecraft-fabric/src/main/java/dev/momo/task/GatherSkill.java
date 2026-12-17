package dev.momo.task;

import com.google.gson.JsonObject;
import java.util.*;
import net.minecraft.client.MinecraftClient;
import net.minecraft.registry.Registries;
import net.minecraft.util.hit.*;
import net.minecraft.util.math.*;
import net.minecraft.world.RaycastContext;

/** Finite gather loop: ordinary sight rays, existing skills, actual inventory gain. */
public final class GatherSkill implements TaskRuntime.Work {
 private final MinecraftClient c=MinecraftClient.getInstance();
 private final String item, canopy;private final int requested;
 private final Map<BlockPos,Integer> blocked=new HashMap<>();
 private final Map<Integer,Integer> blockedDrops=new HashMap<>();private int dropTarget=-1;
 private TaskRuntime.Work child;private BlockPos target,origin,foliage;
 private int baseline,observedCount,totalRays,ticks,scan,idle,clearedLeaves,leavesHere;private String phase="search",lastFailure="",dimension="";
 private BlockPos lastPosition;private net.minecraft.client.world.ClientWorld searchWorld;
 private final GatherSearch search=new GatherSearch();private float searchYaw;
 public GatherSkill(JsonObject args){
  item=SkillArguments.resourceId(args.get("item").getAsString());
  requested=args.get("count").getAsInt();
  canopy=item.endsWith("_log")?item.substring(0,item.length()-4)+"_leaves":null;
 }
 public void start(){if(c.player==null||c.world==null)throw new TaskRuntime.Rejected("world_unavailable");if(!Registries.ITEM.containsId(net.minecraft.util.Identifier.of(item)))throw new TaskRuntime.Rejected("item_unknown");if(origin==null){baseline=observedCount=count();origin=lastPosition=c.player.getBlockPos();searchYaw=c.player.getYaw();searchWorld=c.world;dimension=c.world.getRegistryKey().getValue().toString();}scan=0;idle=12;lastFailure="";foliage=null;phase="search";}
 private int count(){int total=0;for(int i=0;i<c.player.getInventory().size();i++){var stack=c.player.getInventory().getStack(i);if(Registries.ITEM.getId(stack.getItem()).toString().equals(item))total+=stack.getCount();}return total;}
 public TaskRuntime.Step tick(){
  if(++ticks>2400)return fail("gather_timeout");
  if(c.player==null||c.world==null||c.world!=searchWorld||!c.player.isAlive())return fail("world_unavailable");
  observedCount=count();lastPosition=c.player.getBlockPos();
  if(observedCount-baseline>=requested){
   lastFailure="completed";phase="completed";
   return TaskRuntime.Step.done(Map.of("item",item,"countBefore",baseline,"countAfter",observedCount));
  }
  if(PickupCapacity.room(c.player.getInventory(),new net.minecraft.item.ItemStack(Registries.ITEM.get(net.minecraft.util.Identifier.of(item))))<=0)return fail("inventory_full");
  if(c.player.getBlockPos().getSquaredDistance(origin)>1024)return fail("outside_known_terrain");
  if(child!=null){
   TaskRuntime.Step outcome;
   try{outcome=child.tick();}catch(RuntimeException error){outcome=TaskRuntime.Step.failed(TaskRuntime.reason(error,"execution_failed"));}
   if(outcome.state().equals("running"))return outcome;
   child.stop();child=null;
   if(Set.of("server_confirmation_missing","execution_failed","stop_unconfirmed").contains(outcome.reason()))return fail(outcome.reason());
   if(outcome.reason().equals("inventory_full"))return fail("inventory_full");
   if(outcome.state().equals("failed")){lastFailure=outcome.reason();if(target!=null)blocked.put(target,ticks+200);if(dropTarget>=0)blockedDrops.put(dropTarget,ticks+200);}
   dropTarget=-1;
   // Only a just-mined source can be waiting on a new pickup. Movement,
   // clearing foliage and a failed approach need no extra idle period.
   idle=phase.equals("mine")&&target!=null&&!target.equals(foliage)&&outcome.state().equals("succeeded")?0:12;
   target=null;foliage=null;search.clearCue();phase="search";scan=0;return TaskRuntime.Step.running();
  }
  // Pickup entities are already visible normal-player facts, not remote loot scans.
  var drop=c.world.getOtherEntities(c.player,c.player.getBoundingBox().expand(16),e->blockedDrops.getOrDefault(e.getId(),0)<=ticks&&e instanceof net.minecraft.entity.ItemEntity d&&!e.isInvisibleTo(c.player)&&c.player.canSee(e)&&Registries.ITEM.getId(d.getStack().getItem()).toString().equals(item)).stream().min(Comparator.comparingDouble(e->e.squaredDistanceTo(c.player)));
  if(drop.isPresent()){dropTarget=drop.get().getId();var args=new JsonObject();args.addProperty("entityId",dropTarget);begin("pickup",args);return TaskRuntime.Step.running();}
  if(++idle<12)return TaskRuntime.Step.running(); // Allow normal drops/server inventory updates to arrive.
  // At most sixteen sight rays per tick; read only the first visible hit of each.
  BlockHitResult nearest=null;double nearestDistance=Double.POSITIVE_INFINITY;
  String account=c.player.getUuidAsString();
  var wanted=Registries.ITEM.get(net.minecraft.util.Identifier.of(item));
  boolean plantTarget=wanted instanceof net.minecraft.item.BlockItem blockItem&&blockItem.getBlock().getDefaultState().getCollisionShape(c.world,c.player.getBlockPos()).isEmpty();
  var eye=c.player.getEyePos();
  for(int n=0;n<16&&scan<512;n++,scan++){
   totalRays++;
   double[] direction=GatherSight.direction(scan);var end=eye.add(direction[0]*16,direction[1]*16,direction[2]*16);
   // Decorative grass does not hide solid wood/ore from normal vision. A plant
   // being gathered still uses its own outline rather than disappearing from sight.
   var hit=c.world.raycast(new RaycastContext(eye,end,plantTarget?RaycastContext.ShapeType.OUTLINE:RaycastContext.ShapeType.COLLIDER,RaycastContext.FluidHandling.NONE,c.player));
   if(hit.getType()!=HitResult.Type.BLOCK)continue;
   var pos=hit.getBlockPos();if(!c.world.isChunkLoaded(pos)||blocked.getOrDefault(pos,0)>ticks)continue;
   var box=c.player.getBoundingBox();if(GatherSight.belowFeet(pos.getX(),pos.getY(),pos.getZ(),box.minX,box.minZ,box.maxX,box.maxZ,c.player.getY()))continue;
   var state=c.world.getBlockState(pos);String block=Registries.BLOCK.getId(state.getBlock()).toString();
   if(BlockReceipts.CURRENT.protectsPlacement(c.world,account,pos.getX(),pos.getY(),pos.getZ(),block))continue;
   if(!Registries.ITEM.getId(state.getBlock().asItem()).toString().equals(item)&&!GatherSight.normalDrop(block,item)){
    // A visible canopy is a normal cue for wood, not knowledge of a hidden log.
    // Clear only a few reachable leaves if a full sight pass finds no exposed source.
    if(block.equals(canopy)){
     search.noteCanopy(pos.getX(),pos.getZ(),lastPosition.getX(),lastPosition.getZ(),origin.getX(),origin.getZ());
     if(leavesHere<2&&clearedLeaves<8&&c.player.canInteractWithBlockAt(pos,0)&&
        (foliage==null||pos.getSquaredDistance(c.player.getPos())<foliage.getSquaredDistance(c.player.getPos())))
       foliage=pos.toImmutable();
    }
    continue;
   }
   if(state.isToolRequired()&&!c.player.getAbilities().creativeMode){boolean suitable=false;for(int i=0;i<36;i++)if(c.player.getInventory().getStack(i).isSuitableFor(state))suitable=true;if(!suitable){lastFailure="tool_required";blocked.put(pos.toImmutable(),ticks+200);continue;}}
   double distance=eye.squaredDistanceTo(hit.getPos());if(distance<nearestDistance){nearest=hit;nearestDistance=distance;}
  }
  if(nearest!=null){target=nearest.getBlockPos().toImmutable();var args=new JsonObject();args.addProperty("x",target.getX());args.addProperty("y",target.getY());args.addProperty("z",target.getZ());begin("mine",args,nearest.getPos());return TaskRuntime.Step.running();}
  if(scan>=512){
   if(foliage!=null && leavesHere<2 && clearedLeaves<8 && canStillClear(foliage,account)){
    target=foliage;
    clearedLeaves++;
    leavesHere++;
    var args=new JsonObject();
    args.addProperty("x",target.getX());
    args.addProperty("y",target.getY());
    args.addProperty("z",target.getZ());
    begin("mine",args);
    scan=0;
    return TaskRuntime.Step.running();
   }
   foliage=null;
   // A local scan can miss another side of the same hill/canopy. Change
   // viewpoint a few times through ordinary collision navigation; discovery
   // still uses only the first visible hit, never a block/resource enumeration.
   var point=lastFailure.equals("tool_required")?null:search.next(origin.getX(),origin.getZ(),searchYaw);
   if(point!=null){
    leavesHere=0;
    var args=new JsonObject();
    args.addProperty("x",point.x());
    args.addProperty("z",point.z());
    args.addProperty("height","surface");
    begin("navigate",args);
    scan=idle=0;
    return TaskRuntime.Step.running();
   }
   return fail(lastFailure.isEmpty()?"source_not_visible":lastFailure);
  }
  return TaskRuntime.Step.running();
 }
 private boolean canStillClear(BlockPos pos,String account){
  if(!c.world.isChunkLoaded(pos)||blocked.getOrDefault(pos,0)>ticks||!c.player.canInteractWithBlockAt(pos,0))
   return false;
  var actual=Registries.BLOCK.getId(c.world.getBlockState(pos).getBlock()).toString();
  if(!actual.equals(canopy)||BlockReceipts.CURRENT.protectsPlacement(c.world,account,pos.getX(),pos.getY(),pos.getZ(),actual))
   return false;
  var box=c.player.getBoundingBox();
  return !GatherSight.belowFeet(pos.getX(),pos.getY(),pos.getZ(),box.minX,box.minZ,box.maxX,box.maxZ,c.player.getY())
      && BlockSight.hit(c,pos)!=null;
 }
 private void begin(String skill,JsonObject args){
  begin(skill,args,null);
 }
 private void begin(String skill,JsonObject args,Vec3d observedPoint){
  child=skill.equals("mine")?GameSkills.gatherMine(args,observedPoint):GameSkills.create(skill,args);phase=skill;
  try{child.start();}
  catch(RuntimeException error){
   child.stop();child=null;
   lastFailure=TaskRuntime.reason(error,"start_failed");
   if(target!=null)blocked.put(target,ticks+200);
   target=foliage=null;
   search.clearCue();
   phase="search";
  }
 }
 public void pause(){if(child!=null)child.pause();}
 public boolean controlsMining(){return child!=null&&child.controlsMining();}
 public boolean acceptsScreen(Object screen){return child!=null&&child.acceptsScreen(screen);}
 public boolean retrySafe(String reason){return Set.of("source_not_visible","target_not_visible","tool_required","unreachable").contains(reason);}
 public void resume(){if(child!=null)child.resume();}
 public void stop(){if(child!=null){child.stop();child=null;}}
 private TaskRuntime.Step fail(String reason){lastFailure=reason;return TaskRuntime.Step.failed(reason);}
 private static Map<String,Integer> position(BlockPos pos){return Map.of("x",pos.getX(),"y",pos.getY(),"z",pos.getZ());}
 public Map<String,Object> partialEvidence(){return origin==null?Map.of():Map.of("item",item,"requested",requested,"dimension",dimension,"searchOrigin",position(origin),"lastObservedPosition",position(lastPosition),"countBefore",baseline,"countAfter",observedCount,"searchedRays",totalRays,"searchMovesAttempted",search.attempts(),"searchResult",lastFailure);}
 public Map<String,Object> progress(){return Map.of("skill","gather","phase",phase,"item",item,"gained",Math.max(0,count()-baseline),"requested",requested);}
}
