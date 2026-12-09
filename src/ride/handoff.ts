import {check,type Point} from "../stream/table.js";
import {order} from "../stream/values.js";
import type {HandoverSegment} from "../stream/bundle.js";

export interface HandoverDoc {
  id:string;
  jurisdiction:string|null;
  vehicle:string|null;
  fromTrip:string|null;
  toTrip:string|null;
  total:number;
  parts:HandoverSegment[];
  complete:boolean;
  text:string;
  points:Point[];
}

function asDoc(id:string,first:HandoverSegment):HandoverDoc{
  return {id,jurisdiction:first.jurisdiction,vehicle:first.vehicle,fromTrip:first.fromTrip,toTrip:first.toTrip,
    total:first.total,parts:[first],complete:first.total===1,text:first.content,points:[first.point]};
}

/**
 * 线路交接文字按分段送达；同一交接单的分段按序号装配，
 * 全部段收齐且表头一致才算完整的车辆交接材料。
 */
export class HandoverRegistry {
  private readonly docs=new Map<string,HandoverDoc>();

  clone():HandoverRegistry{
    const cloned=new HandoverRegistry();
    for(const doc of this.docs.values()){
      cloned.docs.set(doc.id,{...doc,parts:[...doc.parts],points:[...doc.points]});
    }
    return cloned;
  }

  submit(event:HandoverSegment):HandoverDoc{
    const existing=this.docs.get(event.doc);
    if(!existing){
      const doc=asDoc(event.doc,event);
      this.docs.set(event.doc,doc);
      return doc;
    }
    check(existing.total===event.total,"handover_total",event.point.from,"同一交接单的总段数不一致");
    const header=(a:string|null,b:string|null,code:string)=>{
      if(a===null) return;
      check(b===null||a===b,code,event.point.from,"同一交接单的分段表头不一致");
    };
    header(existing.jurisdiction,event.jurisdiction,"handover_header");
    header(existing.vehicle,event.vehicle,"handover_vehicle");
    header(existing.fromTrip,event.fromTrip,"handover_header");
    header(existing.toTrip,event.toTrip,"handover_header");
    const duplicate=existing.parts.find(part=>part.part===event.part);
    if(duplicate){
      check(duplicate.content===event.content&&duplicate.point.sha256===event.point.sha256,
        "handover_part_conflict",event.point.from,"同一交接分段内容不一致");
      return existing;
    }
    if(existing.jurisdiction===null&&event.jurisdiction) existing.jurisdiction=event.jurisdiction;
    if(existing.vehicle===null&&event.vehicle) existing.vehicle=event.vehicle;
    if(existing.fromTrip===null&&event.fromTrip) existing.fromTrip=event.fromTrip;
    if(existing.toTrip===null&&event.toTrip) existing.toTrip=event.toTrip;
    existing.parts.push(event);
    existing.parts.sort((a,b)=>a.part-b.part);
    existing.text=existing.parts.map(part=>part.content).join("");
    existing.points=existing.parts.map(part=>part.point);
    existing.complete=existing.parts.length===existing.total&&
      existing.parts.every((part,index)=>part.part===index+1);
    return existing;
  }

  get(id:string):HandoverDoc|null{
    return this.docs.get(id)??null;
  }

  list():HandoverDoc[]{
    return [...this.docs.values()].sort((a,b)=>order(a.id,b.id));
  }

  /** 找到与车辆转挂牌衔接对应的完整交接单（车辆材料齐备）。 */
  match(vehicle:string,fromTrip:string,toTrip:string):HandoverDoc|null{
    return this.list().find(doc=>doc.complete&&doc.vehicle===vehicle&&
      doc.fromTrip===fromTrip&&doc.toTrip===toTrip)??null;
  }
}
