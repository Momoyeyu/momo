package dev.momo.task;

import java.util.LinkedHashMap;
import java.util.Map;
import net.minecraft.client.MinecraftClient;
import net.minecraft.entity.Entity;
import net.minecraft.util.hit.BlockHitResult;
import net.minecraft.util.hit.HitResult;
import net.minecraft.util.math.Vec3d;
import net.minecraft.world.RaycastContext;

/** Only the active, game-thread-owned skill may turn. Do not retain a world or queue input. */
final class TargetView {
    private final ViewMotion motion=new ViewMotion();
    private final Object frameOwner = new Object();
    private int stable,missedRays;
    private double error;

    void clear() {
        TurnFrames.CURRENT.clear(frameOwner);
        motion.reset();
        stable=missedRays=0;
    }

    boolean turn(MinecraftClient client, Vec3d point) {
        var player=client.player;
        Vec3d delta=point.subtract(player.getEyePos());
        if (delta.lengthSquared()<1e-10 || !Double.isFinite(delta.lengthSquared()))
            throw new TaskRuntime.Rejected("target_not_visible");
        double horizontal=Math.hypot(delta.x,delta.z);
        double yaw=horizontal<1e-6 ? player.getYaw() : Math.toDegrees(Math.atan2(-delta.x,delta.z));
        double pitch=-Math.toDegrees(Math.atan2(delta.y,horizontal));
        var step=motion.next(player.getYaw(),player.getPitch(),yaw,pitch,
                Math.hypot(player.getX()-player.prevX,player.getZ()-player.prevZ)>=.05);
        if (motion.interpolateFrames())
            TurnFrames.CURRENT.publish(frameOwner, player.getId(), player.age,
                player.getYaw(), player.getPitch(), step.yaw(), step.pitch(), System.nanoTime());
        player.setYaw(step.yaw());
        player.setPitch(step.pitch());
        error=step.remaining();
        return error<=.8;
    }

    // Hit geometry is evaluated again along the actual view, including near thin edges.
    private boolean onBlock(MinecraftClient client, BlockHitResult hit, boolean requireFace) {
        if(!turn(client,hit.getPos())) return false;
        var player=client.player;
        var eye=player.getEyePos();
        var end=eye.add(player.getRotationVec(1).multiply(eye.distanceTo(hit.getPos())+.1));
        var pos=hit.getBlockPos();
        var type=client.world.getBlockState(pos).getCollisionShape(client.world,pos).isEmpty()
            ? RaycastContext.ShapeType.OUTLINE : RaycastContext.ShapeType.COLLIDER;
        var ray=client.world.raycast(new RaycastContext(eye,end,type,RaycastContext.FluidHandling.NONE,player));
        boolean aligned=ray.getType()==HitResult.Type.BLOCK && pos.equals(ray.getBlockPos())
            && (!requireFace || hit.getSide()==ray.getSide());
        if(!aligned && ++missedRays>20)throw new TaskRuntime.Rejected("target_not_visible");
        if(aligned)missedRays=0;
        return aligned;
    }

    private boolean onEntity(MinecraftClient client, Entity target) {
        // Visibility in Minecraft is eye to eye. A fence can hide the torso
        // even while the head is clearly visible. Check only as far as the
        // first intersection with the entity, never behind its front surface.
        var bounds=target.getBoundingBox();
        var eyes=target.getEyePos();
        var point=bounds.contains(eyes) ? eyes : bounds.getCenter();
        if (!turn(client,point)) return false;
        var eye=client.player.getEyePos();
        if (bounds.contains(eye)) return true;
        var end=eye.add(client.player.getRotationVec(1).multiply(eye.distanceTo(point)+.1));
        var hit=bounds.raycast(eye,end);
        return hit.isPresent() && client.world.raycast(new RaycastContext(eye,hit.get(),
            RaycastContext.ShapeType.COLLIDER, RaycastContext.FluidHandling.NONE,client.player))
            .getType()==HitResult.Type.MISS;
    }

    boolean alignedBlock(MinecraftClient client, BlockHitResult hit, boolean requireFace) {
        return settled(onBlock(client,hit,requireFace));
    }

    boolean alignedEntity(MinecraftClient client, Entity entity) {
        return settled(onEntity(client,entity));
    }

    private boolean settled(boolean aligned) {
        stable=aligned ? stable+1 : 0;
        return stable>=2;
    }

    Map<String,Object> telemetry() {
        var metrics=new LinkedHashMap<String,Object>();
        metrics.put("errorDegrees",Math.round(error*100)/100.);
        metrics.put("stableTicks",stable);
        metrics.put("modelTicks",motion.modelTicks());
        metrics.put("predictions",motion.predictions());
        if (motion.comparing())metrics.put("shadowMeanDelta",Math.round(motion.meanShadowDifference()*100)/100.);
        return Map.copyOf(metrics);
    }
}
