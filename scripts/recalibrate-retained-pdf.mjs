import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PDFDocument, PDFArray, PDFName, decodePDFRawStream } from 'pdf-lib';
import { dailySlotPosition, REGULAR_DAILY_LAYOUT, LEGACY_DAILY_LAYOUT } from './regular-order-layout.mjs';

const PT = 72 / 25.4;
const near = (a, b) => Math.abs(a - b) < 1e-5;
const oldV1 = { ...LEGACY_DAILY_LAYOUT, marginLeft:9, gapX:2.6,
  offsetX:[-.2,-.4,-.4,-.5,-.5,-.6,-.1,-.3,-.3,-.4,-.3,-.4,-.2,-.4,-.3,-.3,-.3,-.3],
  offsetY:[0,0,0,0,0,0,-.2,-.2,-.2,-.2,-.2,-.2,-.4,-.4,-.4,-.4,-.4,-.4] };
const oldBatcher = { ...LEGACY_DAILY_LAYOUT, gapX:2.6,
  offsetX:[0,0,0,0,0,0,0,-.2,-.1,-.2,-.2,-.2,-.2,-.3,-.4,-.5,-.6,-.6] };
// Historical placements must stay fixed when the active calibration changes.
// Recognize every previously published layout without applying relative shifts.
const oldV3 = { ...REGULAR_DAILY_LAYOUT,
  marginLeft: 10.2, gapX: 5.475, backShiftX: 0.65, backShiftY: 0.5 };
const oldV2 = { ...oldV3,
  offsetX: oldV3.offsetX.map((x, slot) => slot === 16 ? -.4 : x) };
const layouts = [LEGACY_DAILY_LAYOUT, oldBatcher, oldV1, oldV2, oldV3, REGULAR_DAILY_LAYOUT];
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const decode = (pdf, page) => {
  const contents = page.node.Contents();
  return (contents instanceof PDFArray ? contents.asArray() : [contents])
    .map(ref => Buffer.from(decodePDFRawStream(pdf.context.lookup(ref)).decode()).toString('latin1')).join('\n');
};
const imageHashes = pdf => pdf.getPages().map(page => page.node.Resources().lookup(PDFName.of('XObject')).entries().map(([name, ref]) => {
  const image = pdf.context.lookup(ref);
  assert.equal(image.dict.get(PDFName.of('Subtype')).toString(), '/Image');
  return [name.toString(), image.dict.toString(), hash(image.getContents())];
}));
const translation = block => {
  const found = block.match(/1 0 0 1 ([\d.e+-]+) ([\d.e+-]+) cm/);
  assert.ok(found, 'Missing placement transform');
  return { found:found[0], x:Number(found[1]), y:Number(found[2]) };
};
const coordinate = (slot, layout, back, image) => {
  const p = dailySlotPosition(slot, layout);
  return {
    x:(p.x + (back ? layout.backShiftX : 0) + (back && image ? 67 : 0)) * PT,
    y:(back ? p.top + (image ? 92 : 0) - layout.backShiftY : 304.8 - p.top - 92) * PT,
  };
};

// Rebuild the layout from an existing worker PDF. Embedded JPEGs, fonts,
// labels, order, rotations and scale are retained byte-for-byte. Unknown
// geometry, missing images, or a card-count mismatch must fail closed.
export async function recalibrateRetainedPdf(source, expectedCards) {
  assert.ok(Number.isInteger(expectedCards) && expectedCards > 0 && expectedCards <= 324);
  const pdf = await PDFDocument.load(source);
  const beforeHashes = imageHashes(pdf), expectedStreams = [];
  let fronts = 0, backImages = 0, currentSheetCount = 0, lastWasFront = false;
  for (const page of pdf.getPages()) {
    assert.ok(near(page.getWidth(), 457.2 * PT) && near(page.getHeight(), 304.8 * PT), 'Unexpected sheet size');
    const input = decode(pdf, page);
    const blocks = [...input.matchAll(/q\n[\s\S]*?\nQ/g)].map(m => m[0]);
    const images = blocks.filter(b => /\/Image-[^\s]+ Do/.test(b));
    assert.ok(images.length > 0 && images.length <= 18, 'Unexpected sheet image count');
    const rotations = images.map(b => {
      const transforms = [...b.matchAll(/^(.+) cm$/gm)].map(m => m[1].split(' ').map(Number));
      assert.equal(transforms.length, 4);
      const [, r, s] = transforms;
      assert.ok(near(r[1],0) && near(r[2],0) && near(r[4],0) && near(r[5],0));
      assert.ok((near(r[0],1) && near(r[3],1)) || (near(r[0],-1) && near(r[3],-1)));
      assert.ok(near(s[0],67*PT) && near(s[3],92*PT) && near(s[1],0) && near(s[2],0));
      return near(r[0],-1);
    });
    const back = rotations[0];
    assert.ok(rotations.every(b => b === back));
    if (back) {
      assert.ok(lastWasFront, 'Back page must follow its front');
      assert.ok(images.length <= currentSheetCount);
      backImages += images.length;
    } else {
      currentSheetCount = Math.min(18, expectedCards - fronts);
      assert.equal(images.length, currentSheetCount);
      fronts += images.length;
    }
    lastWasFront = !back;
    const matching = layouts.filter(layout => images.every(block => {
      const p = translation(block);
      return Array.from({length:currentSheetCount},(_,slot)=>coordinate(slot,layout,back,true))
        .some(c=>near(p.x,c.x)&&near(p.y,c.y));
    }));
    assert.ok(matching.length > 0, 'Unrecognized source calibration');
    const layout = matching[0], usedImages = new Set(), usedCuts = new Set();
    let bars = 0;
    const output = input.replace(/q\n[\s\S]*?\nQ/g, block => {
      const image = /\/Image-[^\s]+ Do/.test(block);
      const cut = /0\.78 0\.78 0\.78 RG\n0\.1 w/.test(block);
      const bar = /0 0 0 rg\n0 w/.test(block) && !block.includes('BT');
      if (!image && !cut && !bar) return block;
      const p = translation(block);
      let target;
      if (bar) {
        bars++;
        assert.ok(near(p.x,(7+(back?layout.backShiftX:0))*PT));
        assert.ok(near(p.y,(back?60.4-layout.backShiftY:184.4)*PT));
        target={x:(7+(back?REGULAR_DAILY_LAYOUT.backShiftX:0))*PT,y:(back?60.4-REGULAR_DAILY_LAYOUT.backShiftY:184.4)*PT};
      } else {
        const slot = Array.from({length:currentSheetCount},(_,i)=>i).find(i=>{
          const c=coordinate(i,layout,back,image);return near(p.x,c.x)&&near(p.y,c.y);
        });
        assert.notEqual(slot,undefined,'Unrecognized image/cut position');
        const used=image?usedImages:usedCuts;
        assert.ok(!used.has(slot),'Duplicate card placement');used.add(slot);
        target=coordinate(slot,REGULAR_DAILY_LAYOUT,back,image);
      }
      return block.replace(p.found,`1 0 0 1 ${target.x} ${target.y} cm`);
    });
    assert.equal(bars,1);assert.deepEqual([...usedCuts].sort(),[...usedImages].sort());
    assert.equal(usedImages.size,images.length);
    expectedStreams.push(output);
    page.node.set(PDFName.of('Contents'),pdf.context.register(pdf.context.flateStream(output)));
  }
  assert.equal(fronts,expectedCards,'Retained PDF card count differs from order');
  const bytes=await pdf.save();
  const verified=await PDFDocument.load(bytes);
  assert.deepEqual(imageHashes(verified),beforeHashes,'Embedded artwork changed');
  verified.getPages().forEach((page,i)=>assert.equal(decode(verified,page),expectedStreams[i]));
  return { bytes, report:{cards:fronts,backs:backImages,pages:pdf.getPageCount(),artworkUnchanged:true,labelsUnchanged:true,sourceSha256:hash(source),sha256:hash(bytes)} };
}
