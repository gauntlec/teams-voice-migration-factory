import { describe, expect, it } from 'vitest';
import { fitBoxHeight } from './fitBox';

describe('fitBoxHeight', () => {
  const area = { top: 48, bottom: 900, below: 24 };

  it('runs from the top of the box to the bottom of the page area, less the space kept below', () => {
    expect(fitBoxHeight({ windowHeight: 900, boxTop: 300, area })).toBe(900 - 24 - 300 - 2);
  });

  it('never goes below the bottom of the window', () => {
    expect(fitBoxHeight({ windowHeight: 700, boxTop: 300, area })).toBe(700 - 300 - 2);
  });

  it('stops growing once its top has scrolled past the top of the page area, so what is below it can be reached', () => {
    const atTop = fitBoxHeight({ windowHeight: 900, boxTop: 48, area });
    expect(fitBoxHeight({ windowHeight: 900, boxTop: -400, area })).toBe(atTop);
    expect(fitBoxHeight({ windowHeight: 900, boxTop: -5000, area })).toBe(atTop);
  });

  it('is at least 220 pixels, for a box that starts near the bottom of the screen', () => {
    expect(fitBoxHeight({ windowHeight: 900, boxTop: 850, area })).toBe(220);
  });

  it('uses the window when nothing else scrolls', () => {
    expect(fitBoxHeight({ windowHeight: 800, boxTop: 100, area: null })).toBe(698);
    expect(fitBoxHeight({ windowHeight: 800, boxTop: -300, area: null })).toBe(798);
  });
});
