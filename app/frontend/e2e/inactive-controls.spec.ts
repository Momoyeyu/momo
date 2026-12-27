import {test, expect, type Locator} from "./fixtures";
import {openTab,useStateRestore} from "./helpers";

test.afterEach(useStateRestore());

async function feedback(button: Locator) {
  return button.evaluate(async node => {
    await Promise.allSettled(node.getAnimations({subtree:true}).filter(animation =>
      animation.effect?.getTiming().iterations !== Infinity).map(animation=>animation.finished));
    const style = getComputedStyle(node);
    const line = node.querySelector("svg path");
    return [style.color,style.backgroundColor,style.borderColor,style.boxShadow,style.transform,
      line ? getComputedStyle(line).strokeWidth : ""];
  });
}

test("a running model check keeps its help and focus without accepting another click",async({page})=>{
  const pending=Promise.withResolvers<void>();
  let count=0;
  await page.route("**/api/probe/llm",async route=>{
    count++;
    await pending.promise;
    await route.fulfill({json:{ok:true,detail:"5ms"}});
  });
  await openTab(page,"模型");
  await page.getByRole("button",{name:"配置模型",exact:true}).click();
  const dialog=page.getByRole("dialog");
  const probe=dialog.getByRole("button",{name:"测试",exact:true});
  await probe.click();
  try {
    await expect(probe).toHaveAttribute("data-probe-state","running");
    await expect(probe).toHaveAttribute("aria-disabled","true");
    await page.mouse.move(2,2);
    const rest=await feedback(probe);
    await probe.hover();
    await expect(page.getByRole("tooltip")).toBeVisible();
    expect(await feedback(probe)).toEqual(rest);
    await page.mouse.down();
    try {expect(await feedback(probe)).toEqual(rest);}
    finally {await page.mouse.up();}
    await probe.focus();
    await expect(probe).toBeFocused();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Space");
    expect(count).toBe(1);
  } finally {
    pending.resolve();
  }
  await expect(probe).toHaveAttribute("data-probe-state","passed");
});
