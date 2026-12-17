package dev.momo.task;

import com.google.gson.JsonObject;
import java.util.LinkedHashMap;
import java.util.Map;
import net.minecraft.client.MinecraftClient;
import net.minecraft.entity.Entity;
import net.minecraft.registry.Registries;
import net.minecraft.util.math.BlockPos;

/** Look at one visible target. No walking, mining, item use, key events or persistent pursuit. */
final class LookAtSkill implements TaskRuntime.Work {
    private final MinecraftClient client=MinecraftClient.getInstance();
    private final TargetView view=new TargetView();
    private final BlockPos point;
    private final int id;
    private final EntitySight.Pin<Entity> target;
    private Entity entity;
    private net.minecraft.block.Block block;
    private net.minecraft.client.world.ClientWorld world;
    private int ticks;

    LookAtSkill(JsonObject args, EntitySight.Pin<Entity> target) {
        this.target=target;
        id=args.has("entityId")?args.get("entityId").getAsInt():-1;
        point=id<0?new BlockPos(args.get("x").getAsInt(),args.get("y").getAsInt(),args.get("z").getAsInt()):null;
    }

    public void start() {
        ticks=0;
        view.clear();
        world=client.world;
        if (world==null || client.player==null || client.currentScreen!=null)
            throw new TaskRuntime.Rejected("world_unavailable");
        if (id>=0) {
            entity=target.require(world.getEntityById(id));
            if(!visibleEntity()) throw new TaskRuntime.Rejected("target_not_visible");
        } else {
            if(client.player.getEyePos().squaredDistanceTo(point.toCenterPos())>1024 || !world.isChunkLoaded(point) || BlockSight.hit(client,point)==null)
                throw new TaskRuntime.Rejected("target_not_visible");
            block=world.getBlockState(point).getBlock();
        }
    }

    private boolean visibleEntity(){
        return entity!=null && entity!=client.player && world.getEntityById(id)==entity &&
            !entity.isRemoved() && entity.isAlive() && !entity.isInvisibleTo(client.player) &&
            entity.squaredDistanceTo(client.player)<=1024 && client.player.canSee(entity);
    }

    public TaskRuntime.Step tick() {
        if (world==null || world!=client.world || client.player==null || !client.player.isAlive()
            || client.currentScreen!=null) return TaskRuntime.Step.failed("world_unavailable");
        if (++ticks>60) return TaskRuntime.Step.failed("target_unstable");
        if(id>=0) {
            if(!visibleEntity()) return TaskRuntime.Step.failed("target_lost");
            if(!view.alignedEntity(client,entity))return TaskRuntime.Step.running();
        } else {
            if(!world.isChunkLoaded(point))return TaskRuntime.Step.failed("target_lost");
            var hit=BlockSight.hit(client,point);
            if (hit==null || !world.getBlockState(point).isOf(block))return TaskRuntime.Step.failed("target_lost");
            if(!view.alignedBlock(client,hit,false))return TaskRuntime.Step.running();
        }
        var evidence=new LinkedHashMap<String,Object>(view.telemetry());
        if (id>=0) evidence.put("entityId",id);
        else {
            evidence.put("block",Registries.BLOCK.getId(block).toString());
            evidence.put("x",point.getX());evidence.put("y",point.getY());evidence.put("z",point.getZ());
        }
        evidence.put("aligned",true);
        evidence.put("elapsedGameTicks",ticks);
        return TaskRuntime.Step.done(evidence);
    }
    public void pause(){view.clear();}
    public void resume(){view.clear();}
    public void stop(){view.clear();world=null;entity=null;block=null;}
    public Map<String,Object> progress(){return Map.of("skill","lookAt","ticks",ticks);}
}
