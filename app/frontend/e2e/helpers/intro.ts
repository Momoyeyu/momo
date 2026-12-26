import { expect, type Page } from "../fixtures";

export async function openIntroModel(page: Page) {
  // Settings mounts the inputs before the guide releases the focus boundary.
  await page.locator("[data-intro=tab-models]").click();
  await expect(page.locator(".intro-guide[data-step=llm]")).toHaveAttribute(
    "data-ready",
    "true",
  );
  const model = page.locator("[data-intro=llm]");
  const address = model.locator("input").first();
  await expect(address).toBeEditable();
  await address.click();
  await expect(address).toBeFocused();
  return model;
}
