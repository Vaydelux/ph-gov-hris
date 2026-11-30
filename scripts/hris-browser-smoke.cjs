const { createRequire } = require("node:module");
const { resolve } = require("node:path");
const assert = require("node:assert/strict");
const puppeteer = createRequire(resolve(process.cwd(), "package.json"))("puppeteer");

(async () => {
  const origin = new URL(process.env.HRIS_BROWSER_ORIGIN || "");
  if (origin.protocol !== "http:" || origin.hostname !== "127.0.0.1") throw Error("Loopback fixture required");
  const owner = process.env.HRIS_BROWSER_OWNER_SLIP;
  const other = process.env.HRIS_BROWSER_OTHER_SLIP;
  assert.ok(owner && other && owner !== other);
  const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 1440, height: 900 });
    await page.setRequestInterception(true);
    page.on("request", request => {
      const url = new URL(request.url());
      if (url.hostname === "127.0.0.1" || ["data:", "blob:", "about:"].includes(url.protocol)) void request.continue().catch(() => {});
      else void request.abort().catch(() => {});
    });
    async function login(email, expected, forbidden) {
      await page.goto(origin.href + "#/login", { waitUntil: "domcontentloaded" });
      await page.waitForSelector('input[type="email"]', { visible: true });
      await page.type('input[type="email"]', email);
      await page.type('input[type="password"]', "synthetic-ci-only");
      await page.click('button[type="submit"]');
      await page.waitForFunction((number) => location.hash === "#/payslips" && document.body.innerText.includes("My Payslips") && document.body.innerText.includes(number), { timeout: 20000 }, expected);
      assert.equal(await page.evaluate((number) => document.body.innerText.includes(number), forbidden), false);
      assert.equal(await page.evaluate(() => localStorage.getItem("govhris.token")), null);
    }
    async function logout() {
      await page.waitForSelector('[aria-label="Sign out"]', { visible: true });
      await page.click('[aria-label="Sign out"]');
      await page.waitForFunction(() => location.hash === "#/login" && document.body.innerText.includes("Staff sign in"), { timeout: 15000 });
      await page.goto(origin.href + "#/payslips", { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => location.hash === "#/login", { timeout: 15000 });
    }
    await login("owner@example.test", owner, other);
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction((number) => location.hash === "#/payslips" && document.body.innerText.includes(number), { timeout: 20000 }, owner);
    await page.goto(origin.href+"#/loans",{waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.body.innerText.includes("Loan records")&&document.body.innerText.includes("Synthetic owner")&&document.body.innerText.includes("800.00"),{timeout:20000});
    await page.goto(origin.href+"#/leave",{waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.body.innerText.includes("Leave records")&&document.body.innerText.includes("Synthetic owner")&&document.body.innerText.toUpperCase().includes("CANCELLED"),{timeout:20000});
    await page.goto(origin.href+"#/dashboard",{waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.body.innerText.includes("Workforce overview")&&document.body.innerText.includes("Active loans"),{timeout:20000});
    await logout();
    await login("other@example.test", other, owner);
    await page.goto(origin.href+"#/loans",{waitUntil:"domcontentloaded"});
    await page.waitForFunction(()=>document.body.innerText.includes("Loan records")&&!document.querySelector(".skeleton")&&document.body.innerText.includes("No records"),{timeout:20000}).catch(async()=>{assert.equal(await page.evaluate(()=>document.body.innerText.includes("Synthetic owner")),false);});
    assert.equal(await page.evaluate(()=>document.body.innerText.includes("Synthetic owner")),false);
    await logout();
    console.log("Chromium production-mode session and owned payslip smoke passed");
  } finally { await browser.close(); }
})().catch(error => { console.error(error.message); process.exitCode = 1; });
