import {Timetable} from "../src/network/timetable.js";
import {bundle} from "../src/stream/bundle.js";

/**
 * 合成的枢纽站转挂牌场景：
 * OldA（OldLine）到达 Hub 后，同一辆 Veh7 转挂牌为 NewB（NewLine）继续开往 Ice；
 * AltC 是换车备选。NewB 只有 1 个席位与 1 个辅助席位，构成最后一席争用。
 */
export const throughTimes=()=>({
  festival:"ThroughWinter",
  stops:[
    {id:"Gate",label:"雪灯入口",stepFree:true,minimum:0},
    {id:"Hub",label:"中枢换乘站",stepFree:true,minimum:2},
    {id:"Ice",label:"冰场",stepFree:true,minimum:0},
    {id:"Park",label:"滨河公园",stepFree:true,minimum:1}
  ],
  trips:[
    {id:"OldA",line:"OldLine",places:4,chairs:1,fare:250,calls:[
      {stop:"Gate",arrive:10,depart:10},
      {stop:"Hub",arrive:20,depart:20}
    ]},
    {id:"NewB",line:"NewLine",places:1,chairs:1,fare:170,calls:[
      {stop:"Hub",arrive:25,depart:25},
      {stop:"Ice",arrive:34,depart:34}
    ]},
    {id:"AltC",line:"AltLine",places:6,chairs:1,fare:120,calls:[
      {stop:"Hub",arrive:30,depart:30},
      {stop:"Ice",arrive:40,depart:40}
    ]},
    {id:"ParkD",line:"OldLine",places:8,chairs:2,fare:200,calls:[
      {stop:"Gate",arrive:44,depart:44},
      {stop:"Park",arrive:52,depart:52}
    ]}
  ],
  walks:[],
  vehicles:[{id:"Veh7",label:"7号转挂牌车"}],
  throughs:[
    {id:"TH1",hub:"Hub",vehicle:"Veh7",fromTrip:"OldA",toTrip:"NewB",dwell:3,doc:"Hand1"}
  ],
  sources:[
    {id:"Desk",dispatch:true,boarding:[]},
    {id:"OldCar",dispatch:false,boarding:["OldA"]},
    {id:"NewCar",dispatch:false,boarding:["NewB"]},
    {id:"AltCar",dispatch:false,boarding:["AltC"]}
  ]
});

export const throughModel=()=>new Timetable(throughTimes());

export type IssueOpts={
  party?:string;from?:string;to?:string;at?:number;until?:number;size?:number;chairs?:number;
};
export const issueRow=(ticket:string,o:IssueOpts={})=>[
  "issue",ticket,o.party??"Family",o.from??"Gate",o.to??"Ice",
  String(o.at??1),String(o.until??60),String(o.size??1),String(o.chairs??1)
];
export const boardRow=(ticket:string,trip:string,stop:string,at:number,ready=1)=>
  ["board",ticket,trip,stop,String(at),String(ready)];
export const stayRow=(ticket:string,stop:string,at:number,ready=1,trip?:string)=>
  trip?["stay",ticket,trip,stop,String(at),String(ready)]
      :["stay",ticket,stop,String(at),String(ready)];

/** 交接单 Hand1 的两个分段（跨运营包送达），含引号与制表符的文字也可安全编码。 */
export const handoverPart=(part:number,total=2,doc="Hand1")=>[
  "handover",doc,"JuraHub",String(part),String(total),"Veh7","OldA","NewB",
  part===1
    ?"线路交接第一段：冬季辖区 Hub 枢纽站，Veh7 由 OldLine 转挂牌为 NewLine，标牌更换记录见此段。"
    :"线路交接第二段：原车不换、同一物理车辆继续开行，已在车上的旅客留车续乘；如有人问“是否原车贯通\t”，以本交接为准。"
];

export const pack=bundle;

/** 材料齐备且留车确认先于/后于交接收齐的成功贯通带（交接在前）。 */
export function successTape():Buffer{
  return Buffer.concat([
    pack("D1","Desk",1,[issueRow("P1",{chairs:1})]),
    pack("OC1","OldCar",1,[boardRow("P1","OldA","Gate",10,1)]),
    pack("DH1","Desk",2,[handoverPart(1)]),
    pack("DH2","Desk",3,[handoverPart(2)]),
    pack("OC2","OldCar",2,[stayRow("P1","Hub",23,1)])
  ]);
}

/** 留车确认先到、交接分段后到，收齐瞬间完成跨班。 */
export function stayFirstTape():Buffer{
  return Buffer.concat([
    pack("D1","Desk",1,[issueRow("P3",{chairs:0})]),
    pack("OC1","OldCar",1,[boardRow("P3","OldA","Gate",10,1)]),
    pack("OC2","OldCar",2,[stayRow("P3","Hub",23,1)]),
    pack("DH1","Desk",2,[handoverPart(1)]),
    pack("DH2","Desk",3,[handoverPart(2)])
  ]);
}

/**
 * 最后一席争用带：P2 只买到 Hub（第一段凭单），已核销 OldA 并留车；
 * 交接只到第一段；枢纽 Q1 已独立购下 NewB 最后一席。
 * completeHandover=true 时追加第二段交接（完成跨班将因容量被拒）。
 */
export function raceTape(completeHandover=false):Buffer{
  const parts:Buffer[]=[
    pack("D1","Desk",1,[issueRow("P2",{to:"Hub",at:1,until:30,size:1,chairs:0})]),
    pack("OC1","OldCar",1,[boardRow("P2","OldA","Gate",10,1)]),
    pack("DH1","Desk",2,[handoverPart(1)]),
    pack("DQ1","Desk",3,[issueRow("Q1",{party:"Walk",from:"Hub",to:"Ice",at:22,until:40,size:1,chairs:0})]),
    pack("OC2","OldCar",2,[stayRow("P2","Hub",23,0)])
  ];
  if(completeHandover) parts.push(pack("DH2","Desk",4,[handoverPart(2)]));
  return Buffer.concat(parts);
}

/** 没有枢纽竞争购票的争席观察带。 */
export function pendingTape():Buffer{
  return Buffer.concat([
    pack("D1","Desk",1,[issueRow("P2",{to:"Hub",at:1,until:30,size:1,chairs:0})]),
    pack("OC1","OldCar",1,[boardRow("P2","OldA","Gate",10,1)]),
    pack("OC2","OldCar",2,[stayRow("P2","Hub",23,0)]),
    pack("DH1","Desk",2,[handoverPart(1)])
  ]);
}
