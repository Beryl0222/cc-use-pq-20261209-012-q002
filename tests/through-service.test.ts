import test from "node:test";
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {join} from "node:path";
import {intake} from "../src/office/intake.js";
import {handoffStatus,ticketThrough,linksThrough,seatRequest,seatArbitration,continuations} from "../src/office/through.js";
import {accounts} from "../src/office/service.js";
import {extract} from "../src/office/evidence.js";
import {publish,verify} from "../src/office/certificates.js";
import {Workbench} from "../src/ride/ledger.js";
import {TableReader} from "../src/stream/table.js";
import {Bundles} from "../src/stream/bundle.js";
import {folder,put} from "./fixture.js";
import {
  throughModel,throughTimes,successTape,stayFirstTape,raceTape,pendingTape,
  pack,issueRow,boardRow,stayRow,handoverPart,
} from "./throughFixture.js";

const run=promisify(execFile);

function receive(input:Buffer,target=new Workbench(throughModel())){
  const reader=new TableReader();
  const batches=new Bundles(part=>target.submit(part));
  reader.push(input,row=>batches.row(row));
  reader.finish();
  batches.finish(reader.offset);
  return target;
}

test("车辆交接与留车材料齐备后，原车记录才跨进下一班并分别结算",async()=>{
  await folder(async dir=>{
    const path=await put(dir,"through.tsv",successTape());
    const read=await intake(path,throughModel(),8192);
    const verdict=ticketThrough(read,"P1");
    const junction=verdict.junctions[0]!;
    assert.ok(junction);
    assert.equal(junction.link,"TH1");
    assert.equal(junction.bridged,true);
    assert.equal(junction.immediate,true);
    assert.deepEqual(junction.blockers,[]);
    assert.equal(junction.materials.vehicle.state,"complete");
    assert.equal(junction.materials.vehicle.parts.have,2);
    assert.equal(junction.materials.passenger.state,"confirmed");
    assert.equal(junction.taking.trip,"NewB");
    assert.equal(junction.original.trip,"OldA");

    const ticket=read.desk.tickets.get("P1");
    assert.equal(ticket.status,"complete");
    assert.equal(ticket.itinerary[1].state,"boarded");
    assert.equal(ticket.itinerary[1].through?.doc,"Hand1");
    assert.equal(ticket.itinerary[1].through?.vehicle,"Veh7");
    assert.deepEqual(ticket.itinerary[1].evidence,read.desk.tickets.stays.get("P1")!.point);
    assert.equal(read.desk.tickets.bridges.get("P1")?.toTrip,"NewB");

    const handoff=handoffStatus(read);
    assert.equal(handoff.allComplete,true);
    assert.equal(handoff.docs[0].parts,2);
    assert.match(handoff.docs[0].sha256,/^[a-f0-9]{64}$/);
    assert.equal(handoff.docs[0].proof.length,2);

    const report=continuations(read);
    assert.equal(report.through.rows.length,1);
    assert.deepEqual(report.totals,{throughPassengers:1,transferPassengers:0,throughChairs:1,transferChairs:0});
    assert.equal(report.through.rows[0].takingLine,"NewLine");
    assert.equal(report.through.rows[0].originalLine,"OldLine");
    assert.equal(report.through.rows[0].fareTaking,170);
    assert.equal(report.through.rows[0].fareOriginal,250);
    assert.equal(report.transfer.rows.length,0);

    const usage=accounts(read);
    const newLine=usage.find(row=>row.line==="NewLine")!;
    const oldLine=usage.find(row=>row.line==="OldLine")!;
    assert.equal(newLine.passengers,1);
    assert.equal(newLine.fare,170);
    assert.equal(newLine.throughPassengers,1);
    assert.equal(newLine.throughFare,170);
    assert.equal(oldLine.passengers,1);
    assert.equal(oldLine.fare,250);
    assert.equal(oldLine.ordinaryPassengers,1);

    const extracted=await extract(path,read,handoff.docs[0].proof);
    assert.deepEqual(extracted.map(row=>row.fields[0]),["handover","handover"]);
    assert.equal(extracted[1].fields[8].includes("原车不换"),true);

    const overview=linksThrough(read,{stop:"Hub"});
    assert.equal(overview.links[0]!.claimCount,1);
    assert.equal(overview.links[0]!.bridgedCount,1);
    assert.equal(overview.links[0]!.readyCount,1);
  });
});

test("新的分段记录在任意读取块长下产生相同的交接与贯通结论",async()=>{
  await folder(async dir=>{
    const path=await put(dir,"through.tsv",successTape());
    const small=await intake(path,throughModel(),1);
    const big=await intake(path,throughModel(),8192);
    assert.deepEqual(handoffStatus(small),handoffStatus(big));
    assert.deepEqual(ticketThrough(small,"P1").junctions.map(j=>[j.bridged,j.immediate]),
      ticketThrough(big,"P1").junctions.map(j=>[j.bridged,j.immediate]));
    assert.deepEqual(continuations(small),continuations(big));
  });
});

test("留车确认先到、交接分段后到，收齐最后一段时自动跨班",async()=>{
  await folder(async dir=>{
    const path=await put(dir,"first.tsv",stayFirstTape());
    const read=await intake(path,throughModel(),7);
    const verdict=ticketThrough(read,"P3").junctions[0]!;
    assert.equal(verdict.bridged,true);
    assert.equal(verdict.immediate,true);
    assert.equal(continuations(read).totals.throughPassengers,1);
    assert.equal(read.desk.tickets.get("P3").itinerary[1].through?.link,"TH1");
  });
});

test("第一段凭单只到枢纽时，材料齐备后动态追加接手贯通票段并正确计费",async()=>{
  await folder(async dir=>{
    const tape=Buffer.concat([pendingTape(),pack("DH2","Desk",3,[handoverPart(2)])]);
    const path=await put(dir,"dynamic.tsv",tape);
    const read=await intake(path,throughModel(),8192);
    const ticket=read.desk.tickets.get("P2");
    assert.equal(ticket.status,"complete");
    assert.equal(ticket.itinerary.length,2);
    assert.equal(ticket.price,420);
    assert.equal(ticket.itinerary[1].segment.trip,"NewB");
    assert.equal(ticket.itinerary[1].state,"boarded");
    assert.equal(ticket.itinerary[1].through?.doc,"Hand1");
    assert.equal(read.desk.tickets.bridges.get("P2")?.segment.trip,"NewB");
    const report=continuations(read);
    assert.equal(report.totals.throughPassengers,1);
    assert.equal(report.through.rows[0].passengers,1);
    assert.equal(report.through.rows[0].fareTaking,170);
    assert.equal(accounts(read).find(row=>row.line==="NewLine")?.throughPassengers,1);
    const verdict=ticketThrough(read,"P2").junctions[0]!;
    assert.equal(verdict.bridged,true);
    assert.equal(verdict.immediate,true);
  });
});

test("交接未收齐时留车主张不跨班，枢纽仍可按剩余席位独立购票",async()=>{
  await folder(async dir=>{
    const path=await put(dir,"pending.tsv",pendingTape());
    const read=await intake(path,throughModel(),8192);
    const verdict=ticketThrough(read,"P2").junctions[0]!;
    assert.equal(verdict.bridged,false);
    assert.equal(verdict.immediate,false);
    assert.deepEqual(verdict.blockers.map(b=>b.code),["handover_partial"]);
    assert.equal(verdict.materials.vehicle.state,"partial");
    assert.equal(verdict.materials.vehicle.parts.have,1);
    assert.equal(verdict.materials.passenger.state,"confirmed");
    assert.equal(verdict.capacity.held,false);

    const report=seatArbitration(read,seatRequest({
      link:"TH1",ticket:"P2",at:23,until:60,limit:3,
      counter:{from:"Hub",to:"Ice",after:22,by:40,places:1,chairs:0}
    }));
    assert.deepEqual(report.contested.room,{places:1,chairs:1});
    assert.equal(report.race.places,true);
    assert.equal(report.through!.immediate,false);
    assert.equal(report.counter!.immediate,true);
    assert.equal(report.counter!.plans[0].rides[0].segment.trip,"NewB");
    assert.equal(report.ordering.counterFirst!.honorsCounter,true);
    assert.equal(report.ordering.throughFirst!.honorsThrough,false);
    const switchTrips=report.alternatives.through.flatMap(plan=>plan.rides.map(ride=>ride.segment.trip));
    assert.ok(switchTrips.includes("AltC"));
    assert.equal(report.through!.deadline,25);
    assert.equal(report.through!.switchAfter,25);

    // 整条辖区交接只到第一段时，既有凭单仍可签发并复算核账凭单。
    const receipt=publish(read,{title:"分段交接未齐",party:null});
    assert.equal(verify(read,receipt).verified,true);
    assert.equal(receipt.counts.issued,1);
  });
});

test("尚无留车确认时枢纽可独立售出最后一席，车内主张只能改换乘",async()=>{
  await folder(async dir=>{
    const tape=Buffer.concat([
      pack("D1","Desk",1,[issueRow("P9",{to:"Hub",at:1,until:30,size:1,chairs:0})]),
      pack("OC1","OldCar",1,[boardRow("P9","OldA","Gate",10,1)]),
      pack("DQ1","Desk",2,[issueRow("Q9",{party:"Walk",from:"Hub",to:"Ice",at:22,until:40,size:1,chairs:0})])
    ]);
    const path=await put(dir,"no-stay.tsv",tape);
    const read=await intake(path,throughModel(),8192);
    // 枢纽独立购票正常兑现，占下 NewB 最后一席。
    assert.equal(read.desk.tickets.get("Q9").itinerary[0].segment.trip,"NewB");
    assert.deepEqual(read.desk.tickets.loads.room({trip:"NewB",first:0,last:1}),{places:0,chairs:1});
    const verdict=ticketThrough(read,"P9",{at:23}).junctions[0]!;
    assert.equal(verdict.bridged,false);
    assert.equal(verdict.immediate,false);
    assert.ok(verdict.blockers.some(b=>b.code==="stay_missing"));
    assert.ok(verdict.blockers.some(b=>b.code==="vehicle_material"));
    assert.ok(verdict.blockers.some(b=>b.code==="capacity"));
    assert.deepEqual(verdict.switchTo.map(plan=>plan.rides[0].segment.trip),["AltC"]);
    assert.equal(continuations(read).totals.throughPassengers,0);
  });
});

test("最后一席已被枢纽购票兑现后，补送交接完成也不能强占，并指向换乘方案",async()=>{
  await folder(async dir=>{
    const complete=raceTape(true);
    const path=await put(dir,"race.tsv",raceTape(false));
    const fullPath=await put(dir,"race-complete.tsv",complete);
    await assert.rejects(intake(fullPath,throughModel(),8192),{code:"capacity"});

    const read=await intake(path,throughModel(),8192,true);
    assert.equal(read.fault,null);
    assert.equal(read.desk.history().length,5);
    assert.equal(read.desk.tickets.byId.get("Q1")?.itinerary[0].segment.trip,"NewB");
    assert.equal(read.desk.tickets.bridges.size,0);
    const verdict=ticketThrough(read,"P2",{at:23}).junctions[0]!;
    assert.equal(verdict.bridged,false);
    assert.ok(verdict.blockers.some(b=>b.code==="handover_partial"));
    assert.ok(verdict.blockers.some(b=>b.code==="capacity"));
    assert.deepEqual(verdict.switchTo.map(plan=>plan.rides[0].segment.trip),["AltC"]);

    const poisoned=await intake(fullPath,throughModel(),8192,true);
    assert.equal(poisoned.fault?.code,"capacity");
    assert.equal(poisoned.desk.history().length,5);
    assert.equal(poisoned.desk.tickets.handovers.get("Hand1")?.complete,false);
    assert.equal(poisoned.desk.tickets.bridges.size,0);
    assert.equal(poisoned.desk.tickets.byId.get("Q1")?.status,"open");
  });
});

test("留车确认的来源权限、时刻与无障碍闸门逐项生效",()=>{
  const base=Buffer.concat([
    pack("D1","Desk",1,[issueRow("P4",{chairs:0})]),
    pack("OC1","OldCar",1,[boardRow("P4","OldA","Gate",10,1)])
  ]);
  assert.throws(()=>receive(Buffer.concat([base,pack("AC1","AltCar",1,[stayRow("P4","Hub",23,0)])])),
    {code:"onboard_source"});

  const earlyRows=(stayAt:number,ready=0)=>Buffer.concat([
    pack("D1","Desk",1,[issueRow("P5",{chairs:0})]),
    pack("OC1","OldCar",1,[boardRow("P5","OldA","Gate",10,1)]),
    pack("DH1","Desk",2,[["handover","Hand1","JuraHub","1","2","Veh7","OldA","NewB","段一"]]),
    pack("DH2","Desk",3,[["handover","Hand1","JuraHub","2","2","Veh7","OldA","NewB","段二"]]),
    pack("OC2","OldCar",2,[stayRow("P5","Hub",stayAt,ready)])
  ]);
  assert.throws(()=>receive(earlyRows(21)),{code:"through_time"});
  const target=receive(Buffer.concat([
    pack("D1","Desk",1,[issueRow("P5",{chairs:0})]),
    pack("OC1","OldCar",1,[boardRow("P5","OldA","Gate",10,1)]),
    pack("DH1","Desk",2,[["handover","Hand1","JuraHub","1","2","Veh7","OldA","NewB","段一"]]),
    pack("DH2","Desk",3,[["handover","Hand1","JuraHub","2","2","Veh7","OldA","NewB","段二"]])
  ]));
  assert.equal(target.tickets.handovers.get("Hand1")?.complete,true);
  assert.throws(()=>receive(pack("OC2","OldCar",2,[stayRow("P5","Hub",21,0)]),target),{code:"through_time"});
  assert.equal(target.tickets.bridges.size,0);

  const chair=Buffer.concat([
    pack("D1","Desk",1,[issueRow("P6",{chairs:1})]),
    pack("OC1","OldCar",1,[boardRow("P6","OldA","Gate",10,1)]),
    pack("DH1","Desk",2,[["handover","Hand1","JuraHub","1","2","Veh7","OldA","NewB","段一"]]),
    pack("DH2","Desk",3,[["handover","Hand1","JuraHub","2","2","Veh7","OldA","NewB","段二"]]),
    pack("OC2","OldCar",2,[stayRow("P6","Hub",23,0)])
  ]);
  assert.throws(()=>receive(chair),{code:"chair_unready"});
});

test("未经贯通材料的同站核销仍按普通换车分类计数",async()=>{
  await folder(async dir=>{
    const tape=Buffer.concat([
      pack("D1","Desk",1,[issueRow("T1",{chairs:1})]),
      pack("OC1","OldCar",1,[boardRow("T1","OldA","Gate",10,1)]),
      pack("NC1","NewCar",1,[boardRow("T1","NewB","Hub",24,1)])
    ]);
    const path=await put(dir,"transfer.tsv",tape);
    const read=await intake(path,throughModel(),8192);
    const report=continuations(read);
    assert.equal(report.through.rows.length,0);
    assert.equal(report.transfer.rows.length,1);
    assert.equal(report.transfer.rows[0].nextTrip,"NewB");
    assert.equal(report.transfer.rows[0].passengers,1);
    assert.equal(report.totals.transferPassengers,1);
    assert.equal(read.desk.tickets.get("T1").itinerary[1].through??null,null);
  });
});

test("贯通查询与争席仲裁可经 CLI 实际命令执行",async()=>{
  await folder(async dir=>{
    const tt=await put(dir,"timetable.json",JSON.stringify(throughTimes()));
    const good=await put(dir,"good.tsv",successTape());
    const pending=await put(dir,"pending.tsv",pendingTape());
    const seatRequestPath=await put(dir,"seat.json",JSON.stringify({
      link:"TH1",ticket:"P2",at:23,until:60,
      counter:{from:"Hub",to:"Ice",after:22,by:40,places:1,chairs:0}
    }));
    const args=["--timetable",tt,"--chunk","8192"];
    const cli=async(command:string,input:string,extra:string[]=[])=>{
      const child=await run(process.execPath,["dist/src/cli.js",command,"--input",input,...args,...extra]);
      return JSON.parse(child.stdout) as Record<string,unknown>;
    };
    const handoff=await cli("handoff",good);
    assert.equal((handoff.docs as unknown[]).length,1);
    assert.equal((handoff as {allComplete:boolean}).allComplete,true);
    const through=await cli("through",good,["--id","P1"]);
    const junctions=(through.junctions as {bridged:boolean}[]);
    assert.equal(junctions[0].bridged,true);
    const counts=await cli("continuations",good);
    assert.equal((counts.totals as {throughPassengers:number}).throughPassengers,1);
    const seat=await cli("seat",pending,["--request",seatRequestPath]);
    assert.equal((seat.race as {places:boolean}).places,true);
    const links=await cli("through",good,["--stop","Hub"]);
    assert.equal((links.links as unknown[]).length,1);
  });
});
