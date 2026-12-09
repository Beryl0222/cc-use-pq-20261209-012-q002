import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {join} from "node:path";
import {finished,folder,put,times} from "./fixture.js";
import {throughTimes,successTape,pendingTape} from "./throughFixture.js";
const run=promisify(execFile);

await folder(async dir=>{
  const timetable=await put(dir,"timetable.json",JSON.stringify(times()));
  const tape=await put(dir,"tape.tsv",finished());
  const args=["--timetable",timetable,"--input",tape];
  const command=async (name:string,chunk:number,extra:string[]=[])=>{
    const child=await run(process.execPath,["dist/src/cli.js",name,...args,"--chunk",String(chunk),...extra]);
    return JSON.parse(child.stdout);
  };
  const one=await command("intake",1);
  const all=await command("intake",8192);
  assert.deepEqual(one,all);
  assert.equal(one.records,3);
  assert.equal(one.summary.complete,1);
  const ticket=await command("ticket",5,["--id","Alpha"]);
  assert.equal(ticket.status,"complete");
  assert.equal(ticket.itinerary.length,2);
  const filename=join(dir,"receipt.json");
  const result=await command("publish",3,["--title","合成接驳凭单","--output",filename]);
  const back=await command("verify",1,["--report",filename]);
  assert.equal(back.signature,result.signature);
  const evidence=await put(dir,"look-up.json",JSON.stringify({points:[ticket.issue,ticket.itinerary[1].evidence]}));
  const originals=await command("evidence",9,["--request",evidence]);
  assert.equal(originals[1].fields[2],"River");
  assert.equal(back.verified,true);
  console.log(JSON.stringify({bundles:one.records,complete:one.summary.complete,points:originals.length,verified:back.verified}));
});

// 原车贯通（转挂牌留车）合成来件的实际命令核验。
await folder(async dir=>{
  const timetable=await put(dir,"through-timetable.json",JSON.stringify(throughTimes()));
  const good=await put(dir,"through-good.tsv",successTape());
  const pending=await put(dir,"through-pending.tsv",pendingTape());
  const seatRequest=await put(dir,"seat.json",JSON.stringify({
    link:"TH1",ticket:"P2",at:23,until:60,
    counter:{from:"Hub",to:"Ice",after:22,by:40,places:1,chairs:0}
  }));
  const base=["--timetable",timetable,"--chunk","8192"];
  const command=async (name:string,input:string,extra:string[]=[])=>{
    const child=await run(process.execPath,["dist/src/cli.js",name,"--input",input,...base,...extra]);
    return JSON.parse(child.stdout);
  };
  const handoff=await command("handoff",good);
  assert.equal(handoff.allComplete,true);
  assert.equal(handoff.docs[0].parts,2);
  const through=await command("through",good,["--id","P1"]);
  assert.equal(through.junctions[0].bridged,true);
  assert.equal(through.junctions[0].immediate,true);
  const counts=await command("continuations",good);
  assert.deepEqual(counts.totals,{throughPassengers:1,transferPassengers:0,throughChairs:1,transferChairs:0});
  const accounts=await command("accounts",good);
  const newLine=accounts.find((row:{line:string})=>row.line==="NewLine");
  assert.equal(newLine.throughPassengers,1);
  assert.equal(newLine.throughFare,170);
  const seat=await command("seat",pending,["--request",seatRequest]);
  assert.equal(seat.race.places,true);
  assert.equal(seat.through.immediate,false);
  assert.equal(seat.counter.immediate,true);
  const partialHandoff=await command("handoff",pending);
  assert.equal(partialHandoff.allComplete,false);
  const receipt=join(dir,"through-receipt.json");
  const published=await command("publish",pending,["--title","分段交接未齐凭单","--output",receipt]);
  const verified=await command("verify",pending,["--report",receipt]);
  assert.equal(verified.signature,published.signature);
  console.log(JSON.stringify({
    handoverParts:handoff.docs[0].parts,
    throughBridged:through.junctions[0].bridged,
    throughPassengers:counts.totals.throughPassengers,
    newLineThroughFare:newLine.throughFare,
    lastSeatRace:seat.race.places,
    partialHandoverVerifiable:verified.verified
  }));
});
