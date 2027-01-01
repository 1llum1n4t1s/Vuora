const POPUP_HEIGHT = 600;
const BOTTOM_GAP = 8;
const BLOCKS =".toggle-row, .feature-row, .grp--specimen";

async function keepLastBlockWhole({ page }) {
  const bottom = await page.evaluate(
    (selector, limit) => {
      const straddles = (r) => r.top < limit && r.bottom > limit;
      const hasCutText = (block) => {
        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          if (!node.textContent.trim() || !node.parentElement.checkVisibility()) continue;
          const range = document.createRange();
          range.selectNodeContents(node);
          if ([...range.getClientRects()].some(straddles)) return true;
        }
        return false;
      };
      const cut = [...document.querySelectorAll(selector)].filter((el) => el.checkVisibility() && hasCutText(el));
      return Math.max(0, ...cut.map((el) => el.getBoundingClientRect().bottom));
    },
    BLOCKS,
    POPUP_HEIGHT,
  );
  if (bottom) await page.setViewport({ ...page.viewport(), height: Math.ceil(bottom) + BOTTOM_GAP });
}

export default {
  "popup-tune": keepLastBlockWhole,
  "popup-youtube": keepLastBlockWhole,
  "popup-picker": keepLastBlockWhole,
};
