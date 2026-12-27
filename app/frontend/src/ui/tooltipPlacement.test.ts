import { describe, expect, it } from "vitest";
import { placePetHelp } from "./tooltipPlacement";

const bounds = {left:0, top:0, right:320, bottom:440};
const stop = {left:162, right:255, top:249, bottom:281};

describe("desktop pet help", () => {
  it("keeps the English click-through explanation above Take over", () => {
    const card = {width:262, height:110};
    const layout = placePetHelp({x:8, y:175, card, bounds, stop, interactive:true});
    expect(layout.top + layout.height).toBeLessThan(stop.top);
    expect(layout.height).toBe(card.height);
  });

  it("reserves the transparent bridge too, without moving unrelated hints", () => {
    const box = {x:10, y:200, card:{width:145, height:100}, bounds, stop};
    expect(placePetHelp({...box, interactive:false})).toEqual({top:200, height:100});
    const layout = placePetHelp({...box, interactive:true});
    expect(layout.top + layout.height).toBeLessThan(stop.top);
  });

  it("can use a shorter scrollable area rather than block a row or the stop", () => {
    const row = {left:17, right:253, top:124, bottom:155};
    const layout = placePetHelp({x:17, y:163, card:{width:236, height:214}, bounds, stop, row, interactive:false});
    expect(layout.top).toBeGreaterThan(stop.bottom);
    expect(layout.height).toBeGreaterThan(100);
    expect(layout.top + layout.height).toBeLessThan(bounds.bottom);
  });

  it("does not cover the first key when the pet wraps to four columns", () => {
    const small = {left:0, top:0, right:240, bottom:347};
    const stop = {left:58, right:90, top:60, bottom:92};
    const keys = {left:103, right:224, top:28, bottom:87};
    // Both the one-line preview and the expanded card must clear the keys.
    for (const card of [{width:95, height:36}, {width:224, height:110}]) {
      const fit = placePetHelp({x:8, y:55, card, bounds:small, stop, row:keys, interactive:true});
      expect(fit.top).toBeGreaterThan(stop.bottom);
      expect(fit.height).toBe(card.height);
    }
  });

  it("preserves a complete stop target across pet sizes and toolbar layouts", () => {
    for (const [width,height] of [[240,347], [288,416], [320,440], [360,520], [612,440]]) {
      for (const columns of [1,2,4]) {
        const right = width - 18 - (16 + columns * 31);
        for (const top of [28, 84, 124, 186, height-110, height-40]) {
          const control = {left: Math.max(0,right - (columns === 4 ? 32 : 98)),right,top,bottom:top+32};
          const limits = {left:0,top:0,right:width,bottom:height};
          for (const h of [36,72,90,108,110,137,185,210]) {
            const card = {width:Math.min(262,width-16),height:h};
            for (let y=8; y<=height-h-8; y+=17) {
              // A wide pet window can show the label in a separate column.
              for (const x of [8, width-card.width-8]) {
                const fit = placePetHelp({x,y,card,bounds:limits,stop:control,interactive:true});
                const bottom = fit.top + fit.height;
                const overlaps = x < control.right && x + card.width + 14 > control.left &&
                  fit.top < control.bottom && bottom > control.top;
                if (fit.top < 0 || bottom > height || fit.height <= 0 || overlaps) {
                  throw new Error(JSON.stringify({width, height, columns, control, h, x, y, fit}));
                }
              }
            }
          }
        }
      }
    }
  });
});
