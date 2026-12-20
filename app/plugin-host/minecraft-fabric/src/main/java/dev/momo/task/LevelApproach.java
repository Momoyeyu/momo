package dev.momo.task;

import net.minecraft.block.Blocks;
import net.minecraft.client.MinecraftClient;
import net.minecraft.util.math.BlockPos;
import net.minecraft.util.math.MathHelper;

/**
 * Short, clear stretches only. Yield to the normal planner on the first
 * uncertain cell. Only the game thread can write the keys owned here.
 */
final class LevelApproach {
    private static LevelApproach active;
    private final MinecraftClient client = MinecraftClient.getInstance();
    private final net.minecraft.client.network.ClientPlayerEntity player = client.player;
    private ApproachMotion.Step pending;
    private boolean sprintHeld;
    private final ApproachMotion motion = new ApproachMotion();
    private final BlockPos goal;
    private final float horizon;
    private final boolean sprint;
    private final Object frames = new Object();
    private boolean lateral;

    boolean lateral() { return lateral; }

    private LevelApproach(BlockPos goal, boolean sprint) {
        this.goal = goal;
        this.sprint = sprint;
        this.horizon = NavigationBounds.horizonPitch(client.player.getPitch());
    }

    static LevelApproach start(BlockPos goal, boolean sprint) {
        var player=MinecraftClient.getInstance().player;
        if (player==null || Math.abs(player.getPitch()-NavigationBounds.horizonPitch(player.getPitch()))>7) return null;
        var approach = new LevelApproach(goal,sprint);
        return approach.clear(goal.getX()+.5,goal.getZ()+.5,true) ? approach : null;
    }

    private boolean clear(double targetX,double targetZ,boolean full) {
        var p = client.player;
        if (p == null || p!=player || client.world == null || !p.isAlive() || !p.isOnGround() || p.hasVehicle() ||
            p.isSleeping() || p.isSpectator() || p.isClimbing() || p.isTouchingWater() ||
            p.isInLava() || p.isUsingItem() || p.horizontalCollision || Math.abs(p.getY()-goal.getY())>.001 ||
            client.currentScreen != null || !client.isWindowFocused() ||
            dev.momo.CompanionClient.physicalTakeoverPending()) return false;
        double dx = targetX-p.getX(), dz = targetZ-p.getZ();
        double distance = Math.hypot(dx,dz);
        if (!Double.isFinite(distance) || distance>(full?14:14.25)) return false;
        // Confirm the whole short corridor once, then recheck the stopping
        // envelope ahead as the floor or route changes. Do not load chunks.
        int count=Math.max(1,(int)Math.ceil(distance*3));
        int through=full?count:Math.min(count,6);
        for (int i=0; i<=through; i++) {
            double x=p.getX()+dx*i/count, z=p.getZ()+dz*i/count;
            for (int bx=MathHelper.floor(x-.76); bx<=MathHelper.floor(x+.76); bx++)
                for (int bz=MathHelper.floor(z-.76); bz<=MathHelper.floor(z+.76); bz++) {
                    var feet = new BlockPos(bx,goal.getY(),bz);
                    if (!safe(feet)) return false;
                }
        }
        return true;
    }

    private boolean safe(BlockPos feet) {
        var world=client.world;
        if (!world.isChunkLoaded(feet) || !world.getWorldBorder().contains(feet) ||
            !world.getBlockState(feet).isAir() || !world.getBlockState(feet.up()).isAir()) return false;
        var surface = feet.down();
        var floor = world.getBlockState(surface);
        return floor.isFullCube(world,surface) && floor.getFluidState().isEmpty() &&
            !floor.isOf(Blocks.MAGMA_BLOCK) && !floor.isOf(Blocks.SLIME_BLOCK) &&
            !floor.isOf(Blocks.ICE) && !floor.isOf(Blocks.PACKED_ICE) && !floor.isOf(Blocks.BLUE_ICE) &&
            !floor.isOf(Blocks.FROSTED_ICE) && !floor.isOf(Blocks.SOUL_SAND) &&
            !floor.isOf(Blocks.HONEY_BLOCK) && !floor.isOf(Blocks.POWDER_SNOW);
    }

    boolean tick() {
        return step(goal.getX()+.5,goal.getZ()+.5,false);
    }

    boolean follow(double x,double y,double z) {
        return Math.abs(goal.getY()-y)<.15 && step(x,z,true);
    }

    private boolean step(double x,double z,boolean follow) {
        releaseSprint();
        if (!clear(x,z,false)) return false;
        var p=client.player;
        double dx=x-p.getX(), dz=z-p.getZ();
        double vx=p.getX()-p.prevX, vz=p.getZ()-p.prevZ;
        var step = follow ? motion.follow(p.getYaw(),p.getPitch(),horizon,dx,dz,vx,vz)
                          : motion.next(p.getYaw(),p.getPitch(),horizon,dx,dz,vx,vz,goal.equals(p.getBlockPos()));
        if (step==null) return false;
        TurnFrames.CURRENT.publish(frames,p.getId(),p.age,p.getYaw(),p.getPitch(),step.yaw(),step.pitch(),System.nanoTime());
        p.setYaw(step.yaw());
        p.setPitch(step.pitch());
        pending = step;
        active = this;
        lateral = step.action()==StridePolicy.Action.DIAGONAL || step.action()==StridePolicy.Action.SIDE;
        return true;
    }

    /** No direction is held between ticks. Cancellation before KeyboardInput.tick
     * therefore needs no synthetic key-up and cannot erase a real direction. */
    static void apply(net.minecraft.client.input.Input input, float scale) {
        var owner = active;
        if (owner == null || owner.pending == null || owner.player.input != input) return;
        var step = owner.pending;
        owner.pending = null;
        var c = owner.client;
        if (c.player != owner.player || !dev.momo.CompanionClient.acceptsStride(c)) return;
        if (input.pressingForward || input.pressingBack || input.pressingLeft || input.pressingRight ||
                input.jumping || input.sneaking) {
            dev.momo.CompanionClient.physicalInput();
            return;
        }
        var action = step.action();
        input.pressingForward = action != StridePolicy.Action.COAST && action != StridePolicy.Action.SIDE;
        input.pressingLeft = owner.lateral && step.left();
        input.pressingRight = owner.lateral && !step.left();
        input.movementForward = input.pressingForward ? scale : 0;
        input.movementSideways = input.pressingLeft ? scale : input.pressingRight ? -scale : 0;
        // StickyKeyBinding treats true as an edge. Never flip a player's
        // toggle. Vanilla still decides whether sprinting is possible.
        if (owner.sprint && action == StridePolicy.Action.SPRINT &&
                !c.options.getSprintToggled().getValue() && !c.options.sprintKey.isPressed()) {
            c.options.sprintKey.setPressed(true);
            owner.sprintHeld = true;
        }
    }

    private void releaseSprint() {
        if (sprintHeld) {
            client.options.sprintKey.setPressed(false);
            sprintHeld=false;
        }
    }

    boolean settled() {
        var player=client.player;
        if (player==null || !goal.equals(player.getBlockPos())) return false;
        // Vanilla keeps some residual speed after releasing the keys.
        // Do not acknowledge a grazing pass at the far edge of a cell.
        double vx=player.getX()-player.prevX, vz=player.getZ()-player.prevZ;
        return ApproachMotion.canStop(goal.getX()+.5-player.getX(),goal.getZ()+.5-player.getZ(),vx,vz);
    }

    void stop() {
        if (active==this) active=null;
        pending=null;
        releaseSprint();
        TurnFrames.CURRENT.clear(frames);
    }
}
