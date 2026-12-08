const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const MEDIA = path.join(__dirname, '.cursor', 'stores', 'self', 'media');
fs.mkdirSync(MEDIA, { recursive: true });

(async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto('http://127.0.0.1:8780/index.html', { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(400);

  async function shot(name, locator) {
    const el = typeof locator === 'string' ? page.locator(locator).first() : locator;
    await el.scrollIntoViewIfNeeded();
    await page.waitForTimeout(150);
    const box = await el.boundingBox();
    const out = path.join(MEDIA, name);
    if (box) {
      await page.screenshot({
        path: out,
        clip: {
          x: Math.max(0, box.x - 8),
          y: Math.max(0, box.y - 8),
          width: Math.min(640, box.width + 24),
          height: Math.min(280, box.height + 24)
        }
      });
      console.log('SHOT', out);
    }
    return out;
  }

  const onBoxnow = await page.evaluate(() => {
    const ship = document.querySelector('input[name="ship_to_id[2]"]:checked');
    const lc = document.querySelector('input[name="locker_courier"]:checked');
    const cod = document.querySelector('input[name="payment_id"][value="1"]');
    const row = cod && cod.closest('label');
    const hint = document.querySelector('[data-locker-courier-row=boxnow] .co-option-row__hint');
    return {
      ship: ship && ship.value,
      locker: lc && lc.value,
      codDisabled: !!(cod && cod.disabled),
      isDisabledClass: !!(row && row.classList.contains('is-disabled')),
      hint: hint ? hint.textContent.trim() : null
    };
  });
  console.log('ON_BOXNOW', JSON.stringify(onBoxnow, null, 2));
  await shot('boxnow-cod-enabled.png', '#checkout-payments .co-option-stack');

  await page.locator('label[data-payment=cod]').click();
  await page.waitForTimeout(100);
  const codSelected = await page.evaluate(() => {
    const cod = document.querySelector('input[name="payment_id"][value="1"]');
    return { checked: !!(cod && cod.checked), disabled: !!(cod && cod.disabled) };
  });
  console.log('COD_SELECTED', JSON.stringify(codSelected));
  await shot('boxnow-cod-selected.png', '#checkout-payments .co-option-stack');

  const ok =
    onBoxnow.ship === 'boxnow' &&
    onBoxnow.locker === 'boxnow' &&
    onBoxnow.codDisabled === false &&
    onBoxnow.isDisabledClass === false &&
    !/НЕ ПОДДЪРЖА НАЛОЖЕН/i.test(onBoxnow.hint || '') &&
    codSelected.checked === true &&
    codSelected.disabled === false;

  console.log(ok ? 'PASS' : 'FAIL');
  await browser.close();
  process.exit(ok ? 0 : 1);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
