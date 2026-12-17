package dev.momo.task;

import com.google.gson.JsonObject;
import java.util.function.Function;
import java.util.function.Predicate;
import net.minecraft.block.BlockRenderType;
import net.minecraft.block.Portal;
import net.minecraft.block.enums.CameraSubmersionType;
import net.minecraft.client.MinecraftClient;
import net.minecraft.entity.projectile.ProjectileUtil;
import net.minecraft.registry.Registries;
import net.minecraft.util.hit.BlockHitResult;
import net.minecraft.util.hit.HitResult;
import net.minecraft.util.math.BlockPos;
import net.minecraft.util.math.Box;
import net.minecraft.util.math.Vec3d;
import net.minecraft.world.RaycastContext;

/** A single local ray along the rendered view. Never infer its target from body rotation. */
final class CenterSight {
    private CenterSight() {}

    static void append(MinecraftClient client, JsonObject result) {
        var player = client.player;
        var world = client.world;
        var camera = client.gameRenderer.getCamera();
        if (!client.isWindowFocused() || client.isPaused() || client.currentScreen != null || client.getOverlay() != null
                || !client.options.getPerspective().isFirstPerson() || !camera.isReady() || camera.isThirdPerson()
                || client.getCameraEntity() != player || camera.getFocusedEntity() != player || player.getWorld() != world
                || !player.isAlive() || player.isSpectator() || player.isSleeping() || player.hasVehicle()
                || player.hurtTime > 0 || player.getCurrentPortalEffect() != Portal.Effect.NONE
                || camera.getSubmersionType() != CameraSubmersionType.NONE) return;

        var origin = camera.getPos();
        // Camera.setRotation updates this forward vector even between navigation ticks.
        var forward = new Vec3d(camera.getHorizontalPlane());
        var pos = firstVisible(origin, forward, player.getEyePos(), player.getBlockInteractionRange(), end -> {
            var path = new Box(origin, end);
            if (!world.isRegionLoaded(BlockPos.ofFloored(path.minX, path.minY, path.minZ),
                                      BlockPos.ofFloored(path.maxX, path.maxY, path.maxZ))) return null;
            return world.raycast(new RaycastContext(origin, end, RaycastContext.ShapeType.OUTLINE,
                    RaycastContext.FluidHandling.ANY, player));
        }, point -> ProjectileUtil.raycast(player, origin, point, new Box(origin, point).expand(1),
                entity -> !entity.isSpectator() && !entity.isInvisibleTo(player),
                origin.squaredDistanceTo(point)) != null);
        if (pos == null || !world.isChunkLoaded(pos)) return;
        var state = world.getBlockState(pos);
        if (state.isAir() || !state.getFluidState().isEmpty() || state.getRenderType() == BlockRenderType.INVISIBLE)
            return;
        var block = new JsonObject();
        block.addProperty("block", Registries.BLOCK.getId(state.getBlock()).toString());
        block.addProperty("x", pos.getX());
        block.addProperty("y", pos.getY());
        block.addProperty("z", pos.getZ());
        result.add("centerBlock", block);
    }

    static BlockPos firstVisible(Vec3d origin, Vec3d forward, Vec3d eye, double range,
                                 Function<Vec3d, BlockHitResult> cast, Predicate<Vec3d> occluded) {
        double reach = Math.min(5, range);
        // Permit normal render interpolation, never a detached camera or an extended reach.
        if (!Double.isFinite(range) || reach <= 0 || !(origin.squaredDistanceTo(eye) <= 1)
                || !(Math.abs(forward.lengthSquared() - 1) < 1e-4)) return null;
        var direction = forward.normalize();
        var hit = cast.apply(origin.add(direction.multiply(reach)));
        if (hit == null || hit.getType() != HitResult.Type.BLOCK || hit.isInsideBlock()) return null;
        var point = hit.getPos();
        double along = point.subtract(origin).dotProduct(direction);
        if (!(along > 0 && along <= reach) || !(point.squaredDistanceTo(eye) <= reach * reach)
                || !(point.squaredDistanceTo(origin.add(direction.multiply(along))) < 1e-8)
                || occluded.test(point)) return null;
        return hit.getBlockPos();
    }
}
