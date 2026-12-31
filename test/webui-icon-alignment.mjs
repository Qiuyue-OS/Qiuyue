import assert from 'node:assert/strict';

// Compare with the first line, even when the label wraps or has a second paragraph.
export async function assertIconAligned(locator) {
  await locator.waitFor();
  const offset = await locator.evaluate(row => {
    const icon = row.querySelector('.ui-icon');
    const text = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
    let label = text.nextNode();
    while (label && !label.data.trim()) label = text.nextNode();
    const range = document.createRange();
    range.selectNodeContents(label);
    const centerY = rect => rect.top + rect.height / 2;
    return centerY(icon.getBoundingClientRect()) - centerY(range.getClientRects()[0]);
  });
  assert.ok(Math.abs(offset) <= 1, `${locator} icon offset from first line: ${offset}px`);
}
