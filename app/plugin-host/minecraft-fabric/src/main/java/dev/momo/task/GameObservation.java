package dev.momo.task;
import com.google.gson.*;
import net.minecraft.client.MinecraftClient;
import net.minecraft.registry.Registries;
import net.minecraft.item.ItemStack;
import net.minecraft.registry.tag.BlockTags;
import net.minecraft.screen.slot.Slot;
import net.minecraft.util.hit.BlockHitResult;
import net.minecraft.util.hit.HitResult;
import net.minecraft.util.math.BlockPos;
import net.minecraft.util.math.MathHelper;
import net.minecraft.world.RaycastContext;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashSet;

/** Bounded normal-player facts; no hidden entities, underground scans or server privileges. */
public final class GameObservation {
 private static final Gson JSON = new Gson();
 public static java.util.Map<String,Object> daylight(MinecraftClient c){
  var dimension=c.world.getDimension();boolean natural=dimension.natural()&&dimension.hasSkyLight()&&dimension.fixedTime().isEmpty();
  if(!natural)return DaylightState.observe(false,false,false,0);
  var eye=c.player.getEyePos();
  var sky=c.world.raycast(new net.minecraft.world.RaycastContext(eye,new net.minecraft.util.math.Vec3d(eye.x,c.world.getTopY()+1,eye.z),net.minecraft.world.RaycastContext.ShapeType.COLLIDER,net.minecraft.world.RaycastContext.FluidHandling.ANY,c.player));
  boolean visible=sky.getType()==net.minecraft.util.hit.HitResult.Type.MISS;
  boolean clock=false;
  if (!visible) {
   var inventory=c.player.getInventory();
   for (int i=0;i<inventory.size();i++) {
    if (inventory.getStack(i).isOf(net.minecraft.item.Items.CLOCK)) {clock=true;break;}
   }
  }
  return DaylightState.observe(true,visible,clock,visible||clock?c.world.getTimeOfDay():0);
 }
 public static JsonObject stack(ItemStack stack){var o=new JsonObject();o.addProperty("item",Registries.ITEM.getId(stack.getItem()).toString());o.addProperty("count",stack.getCount());o.addProperty("name",stack.getName().getString());o.addProperty("damage",stack.getDamage());o.addProperty("maxDamage",stack.getMaxDamage());
  var components=new JsonObject();
  for(var type:java.util.List.of(net.minecraft.component.DataComponentTypes.ENCHANTMENTS,net.minecraft.component.DataComponentTypes.STORED_ENCHANTMENTS,net.minecraft.component.DataComponentTypes.POTION_CONTENTS,net.minecraft.component.DataComponentTypes.FOOD,net.minecraft.component.DataComponentTypes.BANNER_PATTERNS)){
   var value=stack.get(type);if(value instanceof net.minecraft.component.type.ItemEnchantmentsComponent enchantments&&enchantments.isEmpty())continue;
   if(value instanceof net.minecraft.component.type.BannerPatternsComponent patterns&&patterns.layers().isEmpty())continue;
   if(value!=null){String text=value.toString();components.addProperty(net.minecraft.registry.Registries.DATA_COMPONENT_TYPE.getId(type).toString(),text.substring(0,Math.min(1000,text.length())));}
  }
  o.add("components",components);return o;}
 public static String screenId(net.minecraft.screen.ScreenHandler handler){
  if(handler instanceof net.minecraft.screen.PlayerScreenHandler)return "minecraft:inventory";
  if(handler instanceof net.minecraft.screen.HorseScreenHandler)return "minecraft:horse";
  return Registries.SCREEN_HANDLER.getId(handler.getType()).toString();
 }
 public static JsonArray stationOptions(MinecraftClient c,String query,int limit){
  var result=new JsonArray();var handler=c.player.currentScreenHandler;
  if(handler instanceof net.minecraft.screen.StonecutterScreenHandler stone){
   var recipes=stone.getAvailableRecipes();var names=recipes.stream().map(r->r.id()+" "+Registries.ITEM.getId(r.value().getResult(c.world.getRegistryManager()).getItem())).toList();
   for(int index:StationOptions.matching(names,query,limit)){var recipe=recipes.get(index);var row=new JsonObject();row.addProperty("buttonId",index);row.addProperty("id",recipe.id().toString());row.add("output",stack(recipe.value().getResult(c.world.getRegistryManager())));result.add(row);}
  }else if(handler instanceof net.minecraft.screen.LoomScreenHandler loom){
   var patterns=loom.getBannerPatterns();var names=patterns.stream().map(p->p.getKey().map(k->k.getValue().toString()).orElse(p.value().assetId().toString())).toList();
   for(int index:StationOptions.matching(names,query,limit)){var row=new JsonObject();row.addProperty("buttonId",index);row.addProperty("id",names.get(index));result.add(row);}
  }
  return result;
 }
 public static JsonArray recipes(MinecraftClient c,String query,int limit){
  if(c.player.currentScreenHandler instanceof net.minecraft.screen.StonecutterScreenHandler||c.player.currentScreenHandler instanceof net.minecraft.screen.LoomScreenHandler)return stationOptions(c,query,limit);
  var p=c.player;
  var recipes=new JsonArray();
  for(var recipe:c.world.getRecipeManager().values().stream().filter(r->p.getRecipeBook().contains(r)&&(query.isBlank()||r.id().toString().contains(query)||Registries.ITEM.getId(r.value().getResult(c.world.getRegistryManager()).getItem()).toString().contains(query))).sorted(java.util.Comparator.comparing(r->r.id().toString())).limit(limit).toList()){
   var row=new JsonObject();row.addProperty("id",recipe.id().toString());row.add("output",stack(recipe.value().getResult(c.world.getRegistryManager())));var ingredients=new JsonArray();
   for(var ingredient:recipe.value().getIngredients()){var choices=new JsonArray();for(var choice:java.util.Arrays.stream(ingredient.getMatchingStacks()).limit(4).toList())choices.add(Registries.ITEM.getId(choice.getItem()).toString());ingredients.add(choices);}
   row.add("ingredients",ingredients);recipes.add(row);
  }
  return recipes;
 }
 public static void append(MinecraftClient c, JsonObject result, ObservationRequest request, boolean settled,
                           EntitySight<net.minecraft.entity.Entity> sight, long revision) {
  result.addProperty("pixelsCaptured",request.frame());
  if (request.focus()!=null) result.addProperty("focus",request.focus());
  player(c,result);
  for (var section : request.sections()) {
   switch (section) {
    case DAYLIGHT -> result.add("daylight",JSON.toJsonTree(daylight(c)));
    case CHAT -> result.add("recentChat",JSON.toJsonTree(GameChat.CURRENT.snapshot(c.world)));
    case ENTITIES -> entities(c,result,sight,revision);
    case TERRAIN -> terrain(c,result);
    case RECIPES -> recipePreview(c,result);
    case CURSOR -> cursor(c,result);
    case INVENTORY -> inventory(c,result,null);
    case SLOT -> inventory(c,result,request);
    case STATION -> station(c,result);
    case CENTER -> {
     if (settled) CenterSight.append(c,result);
    }
   }
  }
 }

 /** Shared constant-cost facts. Even daylight needs an inventory scan, so it stays outside this path. */
 private static void player(MinecraftClient c, JsonObject result) {
  var p=c.player;
  var handler=p.currentScreenHandler;
  result.addProperty("gameTick",c.world.getTime());
  result.addProperty("clientFps",c.getCurrentFps());
  result.addProperty("playerName",p.getName().getString());
  result.addProperty("x",p.getX());
  result.addProperty("y",p.getY());
  result.addProperty("z",p.getZ());
  result.addProperty("yaw",p.getYaw());
  result.addProperty("pitch",p.getPitch());
  result.addProperty("screen",c.currentScreen==null ? "world" :
      c.currentScreen instanceof net.minecraft.client.gui.screen.GameMenuScreen ? "pause" :
      c.currentScreen instanceof net.minecraft.client.gui.screen.ingame.InventoryScreen ? "inventory" :
      c.currentScreen instanceof net.minecraft.client.gui.screen.ingame.HandledScreen<?> ? "container" :
      c.currentScreen instanceof net.minecraft.client.gui.screen.DeathScreen ? "death" : "menu");
  result.addProperty("screenHandler",screenId(handler));
  result.addProperty("screenRevision",handler.getRevision());
  result.addProperty("health",p.getHealth());
  result.addProperty("food",p.getHungerManager().getFoodLevel());
  result.addProperty("gameMode",c.interactionManager.getCurrentGameMode().getName());
  result.addProperty("difficulty",c.world.getDifficulty().getName());
  result.addProperty("perspective",c.options.getPerspective().name());
  result.addProperty("experience",p.experienceLevel);
  result.addProperty("onFire",p.isOnFire());
  result.addProperty("inWater",p.isTouchingWater());
  result.addProperty("air",p.getAir());
  result.addProperty("riding",p.hasVehicle());
  result.addProperty("sleeping",p.isSleeping());
  result.addProperty("shieldBlockCount",ShieldBlocks.CURRENT.count(c.world));
  result.addProperty("selectedHotbar",p.getInventory().selectedSlot);
  if (c.getCameraEntity()==p && c.options.getPerspective().isFirstPerson()) {
   // The rendered view may be halfway through a turn owned by navigation.
   var camera=c.gameRenderer.getCamera();
   if (camera.getFocusedEntity()==p && (Math.abs(ViewMotion.wrap(camera.getYaw()-p.getYaw()))>.25
         || Math.abs(camera.getPitch()-p.getPitch())>.25)) {
    var view=new JsonObject();
    view.addProperty("yaw",Math.round(camera.getYaw()*100)/100.);
    view.addProperty("pitch",Math.round(camera.getPitch()*100)/100.);
    result.add("camera",view);
   }
  }
 }

 private static void cursor(MinecraftClient c, JsonObject result) {
  var stack=c.player.currentScreenHandler.getCursorStack();
  var cursor=new JsonObject();
  cursor.addProperty("item",Registries.ITEM.getId(stack.getItem()).toString());
  cursor.addProperty("count",stack.getCount());
  result.add("cursor",cursor);
 }

 private static void inventory(MinecraftClient c, JsonObject result, ObservationRequest single) {
  var slots=new JsonArray();
  var empty=new JsonArray();
  var source=c.player.currentScreenHandler.slots;
  if (single==null) {
   for (var slot:source) appendSlot(slot,slots,empty);
  } else {
   var slot=single.singleSlot(source);
   boolean exists=slot!=null && slot.id==single.slotId();
   result.addProperty("slotExists",exists);
   if (exists) appendSlot(slot,slots,empty);
  }
  result.add("slots",slots);
  result.add("emptySlots",empty);
 }

 private static void appendSlot(Slot slot, JsonArray slots, JsonArray empty) {
  var value=slot.getStack();
  if (value.isEmpty()) {
   empty.add(slot.id);
  } else {
   var row=stack(value);
   row.addProperty("id",slot.id);
   slots.add(row);
  }
 }

 private static void entities(MinecraftClient c, JsonObject result,
                              EntitySight<net.minecraft.entity.Entity> sight, long revision) {
  var p=c.player;
  var entities=new JsonArray();
  var nearby=c.world.getOtherEntities(p,p.getBoundingBox().expand(32),
      e->!e.isInvisibleTo(p) && e.squaredDistanceTo(p)<=1024 && p.canSee(e));
  result.addProperty("entityView",sight.begin(revision));
  if (nearby.size() > EntitySight.LIMIT) result.addProperty("entitiesTruncated",true);
  // In a crowd, dropped stacks already have a dedicated nearbyDrops view.
  // Keep visible actors ahead of them when the entity list would overflow.
  Comparator<net.minecraft.entity.Entity> order=Comparator.comparingDouble(e->e.squaredDistanceTo(p));
  if (nearby.size() > EntitySight.LIMIT && result.has("focus"))
   order=Comparator.comparing((net.minecraft.entity.Entity e)->!(e instanceof net.minecraft.entity.LivingEntity)).thenComparing(order);
  for (var e:nearby.stream().sorted(order).limit(EntitySight.LIMIT).toList()) {
   sight.remember(e.getId(),e);
   var row=new JsonObject();
   row.addProperty("entityId",e.getId());
   row.addProperty("type",Registries.ENTITY_TYPE.getId(e.getType()).toString());
   row.addProperty("name",e.getName().getString());
   row.addProperty("x",e.getX());
   row.addProperty("y",e.getY());
   row.addProperty("z",e.getZ());
   if (e instanceof net.minecraft.entity.LivingEntity living) row.addProperty("health",living.getHealth());
   if (e instanceof net.minecraft.entity.ItemEntity drop) row.add("stack",stack(drop.getStack()));
   entities.add(row);
  }
  result.add("visibleEntities",entities);
  var players=new JsonArray();
  for (var player:c.world.getPlayers()) {
   if (player!=p && !player.isInvisibleTo(p) && p.canSee(player) && player.squaredDistanceTo(p)<=1024)
    players.add(player.getName().getString());
  }
  result.add("visiblePlayers",players);
  var drops=new JsonArray();
  var items=c.world.getEntitiesByClass(net.minecraft.entity.ItemEntity.class,p.getBoundingBox().expand(6),
      item->!item.isInvisibleTo(p) && p.canSee(item) && !item.getStack().isEmpty() && item.squaredDistanceTo(p)<=36);
  items.sort(Comparator.comparingDouble(item->item.squaredDistanceTo(p)));
  for (var item:items.subList(0,Math.min(8,items.size()))) {
   var drop=new JsonObject();
   drop.addProperty("item",Registries.ITEM.getId(item.getStack().getItem()).toString());
   drop.addProperty("count",item.getStack().getCount());
   drop.addProperty("x",Math.round(item.getX()*100)/100.);
   drop.addProperty("y",Math.round(item.getY()*100)/100.);
   drop.addProperty("z",Math.round(item.getZ()*100)/100.);
   drop.addProperty("visible",true);
   drops.add(drop);
  }
  result.add("nearbyDrops",drops);
 }

 private static void terrain(MinecraftClient c, JsonObject result) {
  var p=c.player;
  var eye=p.getEyePos();
  var landmarks=SightLandmarks.collect(eye.x,eye.y,eye.z,p.getYaw(),p.getPitch(),(dx,dy,dz)->{
   var hit=c.world.raycast(new RaycastContext(eye,eye.add(dx,dy,dz),RaycastContext.ShapeType.COLLIDER,
       RaycastContext.FluidHandling.NONE,p));
   if (hit.getType()!=HitResult.Type.BLOCK || !c.world.isChunkLoaded(hit.getBlockPos())) return null;
   var pos=hit.getBlockPos();
   var state=c.world.getBlockState(pos);
   int priority=state.isIn(BlockTags.LOGS)?0:state.isIn(BlockTags.LEAVES)?1:state.hasBlockEntity()?2:3;
   return new SightLandmarks.Hit(pos.getX(),pos.getY(),pos.getZ(),Registries.BLOCK.getId(state.getBlock()).toString(),priority);
  });
  result.add("visibleLandmarks",JSON.toJsonTree(landmarks));
  result.addProperty("biome",c.world.getBiome(p.getBlockPos()).getKey().map(key->key.getValue().toString()).orElse("unknown"));
  if (c.crosshairTarget instanceof BlockHitResult hit && hit.getType()==HitResult.Type.BLOCK)
   result.addProperty("targetBlock",Registries.BLOCK.getId(c.world.getBlockState(hit.getBlockPos()).getBlock()).toString());

  // Preserve the bounded, visible terrain selection used by legacy controls.
  var candidates=new ArrayList<BlockPos>();
  var origin=p.getBlockPos();
  for (var pos:BlockPos.iterate(origin.add(-5,-3,-5),origin.add(5,4,5))) {
   if (!c.world.isChunkLoaded(pos) || c.world.getBlockState(pos).isAir()) continue;
   var center=pos.toCenterPos();
   if (eye.squaredDistanceTo(center)>36) continue;
   var ray=c.world.raycast(new RaycastContext(eye,center,RaycastContext.ShapeType.OUTLINE,
       RaycastContext.FluidHandling.NONE,p));
   if (ray.getType()==HitResult.Type.BLOCK && ray.getBlockPos().equals(pos)) candidates.add(pos.toImmutable());
  }
  candidates.sort(Comparator.<BlockPos>comparingInt(pos->{
   var block=c.world.getBlockState(pos);
   return block.isIn(BlockTags.LOGS)?0:block.isIn(BlockTags.LEAVES)
       || block.isOf(net.minecraft.block.Blocks.CRAFTING_TABLE) || block.hasBlockEntity()?1:2;
  }).thenComparingDouble(pos->eye.squaredDistanceTo(pos.toCenterPos())));
  var selected=new LinkedHashSet<BlockPos>();
  candidates.stream().filter(pos->{
   var state=c.world.getBlockState(pos);
   return !state.isIn(BlockTags.LEAVES) && !state.isIn(BlockTags.LOGS);
  }).sorted(Comparator.comparingDouble(pos->eye.squaredDistanceTo(pos.toCenterPos()))).limit(2).forEach(selected::add);
  for (var pos:candidates) {
   if (selected.size()>=8) break;
   selected.add(pos);
  }
  var visible=new JsonArray();
  for (var pos:selected) {
   var offset=pos.toCenterPos().subtract(eye);
   var block=new JsonObject();
   block.addProperty("block",Registries.BLOCK.getId(c.world.getBlockState(pos).getBlock()).toString());
   block.addProperty("x",pos.getX());
   block.addProperty("y",pos.getY());
   block.addProperty("z",pos.getZ());
   block.addProperty("distance",Math.round(offset.length()*100)/100.);
   block.addProperty("lookYaw",Math.round(MathHelper.wrapDegrees(Math.toDegrees(Math.atan2(-offset.x,offset.z))-p.getYaw())*10)/10.);
   block.addProperty("lookPitch",Math.round((Math.toDegrees(-Math.atan2(offset.y,Math.sqrt(offset.x*offset.x+offset.z*offset.z)))-p.getPitch())*10)/10.);
   visible.add(block);
  }
  result.add("visibleBlocks",visible);
 }

 private static void recipePreview(MinecraftClient c, JsonObject result) {
  var handler=c.player.currentScreenHandler;
  boolean choiceMenu=handler instanceof net.minecraft.screen.StonecutterScreenHandler || handler instanceof net.minecraft.screen.LoomScreenHandler;
  result.add("knownRecipes",choiceMenu?new JsonArray():recipes(c,"",8));
  result.addProperty("recipeQueryAvailable",true);
 }

 private static void station(MinecraftClient c, JsonObject result) {
  var handler=c.player.currentScreenHandler;
  var station=new JsonObject();
  if(handler instanceof net.minecraft.screen.AbstractFurnaceScreenHandler furnace){station.addProperty("cookProgress",furnace.getCookProgress());station.addProperty("fuelProgress",furnace.getFuelProgress());}
  if(handler instanceof net.minecraft.screen.BrewingStandScreenHandler brewing){station.addProperty("brewTime",brewing.getBrewTime());station.addProperty("fuel",brewing.getFuel());}
  if(handler instanceof net.minecraft.screen.EnchantmentScreenHandler enchant){station.add("power",JSON.toJsonTree(enchant.enchantmentPower));station.add("enchantments",JSON.toJsonTree(enchant.enchantmentId));station.add("levels",JSON.toJsonTree(enchant.enchantmentLevel));}
  if(handler instanceof net.minecraft.screen.StonecutterScreenHandler stone){station.addProperty("selectedButtonId",stone.getSelectedRecipe());station.addProperty("optionCount",stone.getAvailableRecipeCount());station.add("options",stationOptions(c,"",8));}
  if(handler instanceof net.minecraft.screen.LoomScreenHandler loom){station.addProperty("selectedButtonId",loom.getSelectedPattern());station.addProperty("optionCount",loom.getBannerPatterns().size());station.add("options",stationOptions(c,"",8));}
  if(handler instanceof net.minecraft.screen.AnvilScreenHandler anvil)station.addProperty("levelCost",anvil.getLevelCost());
  if(handler instanceof net.minecraft.screen.MerchantScreenHandler merchant){var offers=new JsonArray();int i=0;for(var offer:merchant.getRecipes()){if(i>=32)break;var row=new JsonObject();row.addProperty("index",i++);row.add("buy",stack(offer.getDisplayedFirstBuyItem()));row.add("buy2",stack(offer.getDisplayedSecondBuyItem()));row.add("sell",stack(offer.getSellItem()));row.addProperty("disabled",offer.isDisabled());offers.add(row);}station.add("offers",offers);}
  result.add("station",station);
 }
}
