import test from 'node:test';
import assert from 'node:assert/strict';
import { PDFDocument, StandardFonts, rgb, degrees, PDFArray, decodePDFRawStream } from 'pdf-lib';
import { recalibrateRetainedPdf } from './recalibrate-retained-pdf.mjs';
const pt=72/25.4;
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3X8AAAAASUVORK5CYII=','base64');
const xs=[-.2,-.4,-.4,-.5,-.5,-.6,-.1,-.3,-.3,-.4,-.3,-.4,-.2,-.4,-.3,-.3,-.3,-.3];
const close=(a,b)=>assert.ok(Math.abs(a-b)<1e-5,`${a} != ${b}`);
const decode=(pdf,page)=>{const c=page.node.Contents();return(c instanceof PDFArray?c.asArray():[c]).map(r=>Buffer.from(decodePDFRawStream(pdf.context.lookup(r)).decode()).toString()).join('\n');};
async function fixture(kind='v1',{count=35,backs=true,unknown=false}={}){
 const pdf=await PDFDocument.create(),image=await pdf.embedPng(png),font=await pdf.embedFont(StandardFonts.Helvetica);
 const old=[0,0,0,0,0,0,0,-.2,-.1,-.2,-.2,-.2,-.2,-.3,-.4,-.5,-.6,-.6];
 for(let start=0;start<count;start+=18){
  for(const back of backs?[false,true]:[false]){
   const page=pdf.addPage([457.2*pt,304.8*pt]);
   const shiftX=back&&['v2','v3'].includes(kind)?.65:0,shiftY=back&&['v2','v3'].includes(kind)?.5:0;
   page.drawRectangle({x:(7+shiftX)*pt,y:(back?60.4-shiftY:184.4)*pt,width:3.3*pt,height:60*pt,color:rgb(0,0,0)});
   for(let slot=0;slot<Math.min(18,count-start);slot++){
    const row=Math.floor(slot/6);
    const x=(unknown?12:['v2','v3'].includes(kind)?10.2:kind==='v1'?9:9.7)+(slot%6)*(67+(['v2','v3'].includes(kind)?5.475:kind==='legacy'?2.45:2.6))+(['v2','v3'].includes(kind)?(kind==='v2'&&slot===16?-.4:xs[slot]):kind==='v1'?xs[slot]:kind==='batcher'?old[slot]:0)+shiftX;
    const top=15.5+row*98.4+(['v2','v3'].includes(kind)?[.5,-.1,-.4][row]:kind==='v1'?-row*.2:0);
    const y=back?top-shiftY:304.8-top-92;
    page.drawImage(image,{x:(x+(back?67:0))*pt,y:(y+(back?92:0))*pt,width:67*pt,height:92*pt,rotate:degrees(back?180:0)});
    page.drawRectangle({x:x*pt,y:y*pt,width:67*pt,height:92*pt,borderWidth:.1,borderColor:rgb(.78,.78,.78)});
   }
   page.drawText('Customer - retained page label',{x:5*pt,y:300*pt,font,size:8});
  }
 }
 return pdf.save();
}
test('legacy, Batcher, v1, v2 and v3 PDFs preserve artwork and use final screenshot geometry',async()=>{
 for(const kind of ['legacy','batcher','v1','v2','v3']){
  const source=await fixture(kind),result=await recalibrateRetainedPdf(source,35),pdf=await PDFDocument.load(result.bytes);
  assert.equal(result.report.cards,35);assert.equal(result.report.backs,35);assert.equal(result.report.pages,4);
  assert.equal(result.report.artworkUnchanged,true);assert.equal(result.report.labelsUnchanged,true);
  for(const [i,page] of pdf.getPages().entries()){
   const blocks=[...decode(pdf,page).matchAll(/q\n[\s\S]*?\nQ/g)].map(m=>m[0]);
   const back=i%2===1;
   const placements=blocks.filter(b=>b.includes(' Do'));
   placements.forEach((b,slot)=>{
    const t=b.match(/1 0 0 1 ([\d.e+-]+) ([\d.e+-]+) cm/);
    const x=10.35+(slot%6)*72.48+xs[slot];
    const top=15.5+Math.floor(slot/6)*98.4+[.5,-.1,-.4][Math.floor(slot/6)];
    close(Number(t[1])/pt,x+(back?66.3:0));close(Number(t[2])/pt,back?top+91.4:212.8-top);
   });
   const bar=blocks.find(b=>/0 0 0 rg\n0 w/.test(b)),t=bar.match(/1 0 0 1 ([\d.e+-]+) ([\d.e+-]+) cm/);
   close(Number(t[1])/pt,back?6.3:7);close(Number(t[2])/pt,back?59.8:184.4);
  }
  // Reapplying the corrected layout is stable, not another relative shift.
  const again=await recalibrateRetainedPdf(result.bytes,35);
  const same=await PDFDocument.load(again.bytes);
  pdf.getPages().forEach((p,i)=>assert.equal(decode(pdf,p),decode(same,same.getPage(i))));
 }
});
test('front-only PDFs retain the same card count without inventing backs',async()=>{
 const r=await recalibrateRetainedPdf(await fixture('legacy',{count:19,backs:false}),19);
 assert.equal(r.report.pages,2);assert.equal(r.report.backs,0);
});
test('unknown calibration and wrong order quantities fail closed',async()=>{
 await assert.rejects(()=>recalibrateRetainedPdf(fixtureBytes,34));
 const unknown=await fixture('legacy',{unknown:true});
 await assert.rejects(()=>recalibrateRetainedPdf(unknown,35),/Unrecognized/);
});
const fixtureBytes=await fixture();
