// UI smoke test: opens every screen of the mock build in a real browser.
// Fails on page errors, on instance names with no visible width (the bug of the six action buttons),
// and when the new Modrinth selector or chat dialog do not show up.
import { chromium } from "playwright";

const url = process.argv[2] ?? "http://127.0.0.1:4173/";
const problems = [];
const browser = await chromium.launch();
for (const width of [1100, 760]) {
  const page = await browser.newPage({ viewport: { width, height: 720 } });
  await page.addInitScript(() => sessionStorage.setItem("mockLitoral", JSON.stringify({ name: "pedro", uuid: "710d7094d857474cb966a12fd9f760e0", server: "x.dev" })));
  page.on("pageerror", (e) => problems.push(`[${width}] page error: ${e.message}`));
  await page.goto(url);
  await page.waitForSelector("nav.nav");
  const go = async (re) => {
    await page.locator("nav.nav .nav-item", { hasText: re }).first().click();
    await page.waitForTimeout(400);
  };

  await go(/Instanc/i);
  await page.locator(".gcard-title strong").first().waitFor();
  for (const el of await page.locator(".gcard-title strong").all()) {
    const box = await el.boundingBox();
    const text = (await el.textContent())?.trim();
    if (!box || box.width < 40) problems.push(`[${width}] instance name "${text}" is squeezed to ${box?.width ?? 0}px`);
  }

  await go(/Mods/i);
  const tabs = page.locator(".src-tab");
  if ((await tabs.count()) !== 2) problems.push(`[${width}] CurseForge/Modrinth selector missing`);
  await page.locator(".src-tab[data-src=modrinth]").click();
  await page.waitForTimeout(600);
  if ((await page.locator(".pcard").count()) === 0) problems.push(`[${width}] Modrinth catalog shows no projects`);

  await go(/Friends|Amig/i);
  const chat = page.getByRole("button", { name: /^Chat/ }).first();
  if ((await chat.count()) === 0) problems.push(`[${width}] friends list has no Chat button`);
  else {
    await chat.click();
    await page.getByRole("log").waitFor();
    await page.locator(".cmsg").first().waitFor();
    if ((await page.locator("nav.nav").count()) !== 0) problems.push(`[${width}] the chat does not take the whole window`);
    await page.keyboard.press("Escape");
    await page.waitForSelector("nav.nav");
  }

  await go(/Servers/i);
  await go(/Settings/i);
  if ((await page.locator("#g-skin").count()) === 0) problems.push(`[${width}] skin section missing in Settings`);
  await page.close();
}
await browser.close();
if (problems.length) {
  console.error(problems.join("\n"));
  process.exit(1);
}
console.log("UI smoke test passed");
