/**
 * Лизинг + доставка до адрес: hide „Друг ще получи пратката ми“.
 * Other ship/payment combos keep the checkbox.
 */
const { chromium } = require("playwright");
const fs = require("fs");
const path = require("path");

const BASE = process.env.PLASICO_BASE || "http://127.0.0.1:8780/index.html";
const MEDIA = path.join(__dirname, ".cursor", "stores", "self", "media");
fs.mkdirSync(MEDIA, { recursive: true });

function assert(cond, msg) {
  if (!cond) throw new Error(msg);
}

async function altState(page) {
  return page.evaluate(() => {
    const label = document.querySelector("label.co-invoice-check[for=want-alternate-recipient]");
    const cb = document.getElementById("want-alternate-recipient");
    const fields = document.getElementById("alternate-recipient-fields");
    const cs = label ? getComputedStyle(label) : null;
    const ship = document.querySelector('input[name="ship_to_id[2]"]:checked');
    const pay = document.querySelector('input[name="payment_id"]:checked');
    return {
      ship: ship ? ship.value : null,
      pay: pay ? pay.value : null,
      hiddenAttr: !!(label && label.hasAttribute("hidden")),
      displayNone: !!(cs && cs.display === "none"),
      checked: !!(cb && cb.checked),
      fieldsHidden: !!(fields && (fields.hidden || fields.classList.contains("hide"))),
    };
  });
}

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(BASE, { waitUntil: "domcontentloaded", timeout: 30000 });
  await page.waitForTimeout(400);

  await page.locator("#step-ship-method .co-option-row").filter({ hasText: "До адрес" }).first().click();
  await page.waitForTimeout(200);

  let st = await altState(page);
  assert(st.ship === "1", "address ship: " + JSON.stringify(st));
  assert(!st.hiddenAttr && !st.displayNone, "checkbox visible on address without leasing: " + JSON.stringify(st));

  await page.locator("label.co-option-row").filter({ hasText: "На изплащане" }).first().click();
  await page.waitForTimeout(250);
  st = await altState(page);
  assert(st.pay === "8", "leasing pay: " + JSON.stringify(st));
  assert(st.hiddenAttr || st.displayNone, "checkbox hidden for leasing+address: " + JSON.stringify(st));
  assert(!st.checked && st.fieldsHidden, "fields cleared when hidden: " + JSON.stringify(st));

  await page.screenshot({
    path: path.join(MEDIA, "leasing-address-no-alternate-recipient.png"),
    fullPage: false,
  });

  await page.locator("label[data-payment=cod]").click();
  await page.waitForTimeout(200);
  st = await altState(page);
  assert(st.pay === "1", "cod pay: " + JSON.stringify(st));
  assert(!st.hiddenAttr && !st.displayNone, "checkbox returns when leaving leasing: " + JSON.stringify(st));

  console.log("PASS leasing-hide-alternate-recipient");
  await browser.close();
})().catch((e) => {
  console.error("FAIL", e);
  process.exit(1);
});
