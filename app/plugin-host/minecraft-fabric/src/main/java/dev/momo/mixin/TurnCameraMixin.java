package dev.momo.mixin;

import dev.momo.CompanionClient;
import dev.momo.task.TurnFrames;
import net.minecraft.client.MinecraftClient;
import net.minecraft.client.render.Camera;
import net.minecraft.entity.Entity;
import net.minecraft.world.BlockView;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(Camera.class)
public abstract class TurnCameraMixin {
    @Shadow protected abstract void setRotation(float yaw, float pitch);
    @Shadow public abstract float getYaw();
    @Shadow public abstract float getPitch();

    @Inject(method="update", at=@At("TAIL"))
    private void momo$renderTurn(BlockView world, Entity entity, boolean thirdPerson, boolean inverse,
                                 float delta, CallbackInfo callback) {
        var frames = TurnFrames.CURRENT;
        if (!frames.active()) return;
        var client = MinecraftClient.getInstance();
        var player = client.player;
        if (thirdPerson || inverse || player == null || entity != player || world != client.world ||
            client.currentScreen != null || !client.isWindowFocused() || client.isPaused() ||
            player.isSleeping() || player.hasVehicle() || !player.isAlive() || player.isSpectator() ||
            !CompanionClient.controlling() || CompanionClient.physicalTakeoverPending() ||
            getYaw() != player.getYaw() || getPitch() != player.getPitch()) {
            frames.reset();
            return;
        }
        var pose = frames.sample(player.getId(), player.age, getYaw(), getPitch(), delta, System.nanoTime());
        if (pose != null) setRotation(pose.yaw(), pose.pitch());
    }
}
