package dev.momo.task;
/** Wait for server block facts after the local builder stops, not after task start. */
final class BuildSettlement {
 static boolean canHandOff(boolean pathActive,boolean supported,int elapsed){
  return elapsed>=2 && !pathActive && supported;
 }
 private final int grace;private int inactiveTicks;
 BuildSettlement(int grace){if(grace<1)throw new IllegalArgumentException("Invalid grace");this.grace=grace;}
 boolean missingReceiptExpired(boolean active){inactiveTicks=active?0:inactiveTicks+1;return inactiveTicks>=grace;}
}
