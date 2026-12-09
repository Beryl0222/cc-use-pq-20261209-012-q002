import {type Point,check} from "../stream/table.js";
import {type Issue,type Swipe,type Cancel,type HandoverSegment,type StayConfirmation,type Crossing} from "../stream/bundle.js";
import {type Timetable,type Source,type ThroughLink} from "../network/timetable.js";
import {type Plan,type Ride,paths} from "../network/paths.js";
import {Loads,type Load,type Leg} from "./capacity.js";
import {HandoverRegistry,type HandoverDoc} from "./handoff.js";

export type RideState="reserved"|"boarded"|"missed"|"released";
export type ThroughMeta={
  link:string;vehicle:string;doc:string;stay:Point;handover:Point[];
};
export type Coupon=Ride&{state:RideState;usedAt:number|null;evidence:Point|null;through?:ThroughMeta|null};
export type BridgeRecord={
  ticket:string;link:string;vehicle:string;hub:string;doc:string;
  fromTrip:string;toTrip:string;at:number;stay:Point;handover:Point[];segment:Leg;
};
export type Ticket={
  id:string;party:string;origin:string;destination:string;issued:number;deadline:number;
  load:Load;itinerary:Coupon[];price:number;issue:Point;change:Point|null;
  status:"open"|"complete"|"missed"|"cancelled";
};

export function progress(ticket:Ticket){
  return ticket.itinerary.findIndex(item=>item.state==="reserved");
}

function setLeg(ticket:Ticket,index:number,state:RideState,at:number,point:Point){
  const list=[...ticket.itinerary];
  list[index]={...list[index],state,usedAt:at,evidence:point};
  return list;
}

export class Tickets {
  readonly byId=new Map<string,Ticket>();
  readonly loads:Loads;
  readonly handovers:HandoverRegistry;
  readonly stays=new Map<string,StayConfirmation>();
  readonly bridges=new Map<string,BridgeRecord>();
  private clock=0;

  constructor(readonly schedule:Timetable,old?:Tickets) {
    this.loads=old?.loads.clone()??new Loads(id=>schedule.trip(id));
    this.handovers=old?old.handovers.clone():new HandoverRegistry();
    if(old){
      for(const [id,ticket] of old.byId) this.byId.set(id,ticket);
      for(const [id,stay] of old.stays) this.stays.set(id,stay);
      for(const [id,bridge] of old.bridges) this.bridges.set(id,bridge);
      this.clock=old.clock;
    }
  }

  get currentTime(){return this.clock;}

  private addPlan(event:Issue,plan:Plan){
    const load={places:event.size,chairs:event.chairs};
    for(const ride of plan.rides) this.loads.apply({segment:ride.segment,use:load},"reserve");
    return {id:event.ticket,party:event.party,origin:event.from,destination:event.to,issued:event.request,
      deadline:event.deadline,load,price:plan.fare,issue:event.point,change:null,status:"open",
      itinerary:plan.rides.map(ride=>({...ride,state:"reserved",usedAt:null,evidence:null}))} satisfies Ticket;
  }

  issue(event:Issue,origin:Source){
    const at=event.point.from;
    check(origin.dispatch,"dispatch",at,"出票必须由调度来源登记");
    check(!this.byId.has(event.ticket),"ticket_exists",at,"该票号已登记");
    check(this.byId.size<20_000,"ticket_limit",at,"同一来件的票号过多");
    this.advance(event.request,event.point);
    const candidates=paths(this.schedule,this.loads,{from:event.from,to:event.to,after:event.request,
      by:event.deadline,load:{places:event.size,chairs:event.chairs}});
    check(candidates.length,"no_route",at,"没有符合时间和席位要求的接驳路线");
    this.byId.set(event.ticket,this.addPlan(event,candidates[0]));
  }

  get(id:string,at=0){
    const value=this.byId.get(id);
    check(value,"ticket_unknown",at,"找不到对应票号");
    return value;
  }

  private drop(ticket:Ticket,first:number,state:"missed"|"cancelled",at:number,point:Point){
    const list=[...ticket.itinerary];
    for(let i=first;i<list.length;i++){
      const ride=list[i];
      if(ride.state!=="reserved") continue;
      this.loads.apply({segment:ride.segment,use:ticket.load},"release");
      list[i]={...ride,state:state==="missed"&&i===first?"missed":"released",usedAt:at,evidence:point};
    }
    this.byId.set(ticket.id,{...ticket,itinerary:list,status:state,change:point});
  }

  private advance(now:number,point:Point){
    check(now>=this.clock,"event_time",point.from,"接驳事件时刻倒退");
    this.clock=now;
    for(const ticket of this.byId.values()){
      if(ticket.status!=="open") continue;
      const first=progress(ticket);
      if(first>=0&&ticket.itinerary[first].depart<now) this.drop(ticket,first,"missed",now,point);
    }
  }

  cancel(event:Cancel,origin:Source){
    check(origin.dispatch,"dispatch",event.point.from,"调度来源才可撤销车票");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,event.point.from);
    check(ticket.status==="open","ticket_closed",event.point.from,"车票已经结束办理");
    this.drop(ticket,progress(ticket),"cancelled",event.at,event.point);
  }

  board(event:Swipe,origin:Source){
    const byte=event.point.from;
    check(origin.boarding.includes(event.trip),"onboard_source",byte,"该来源无权核销此班次");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,byte);
    check(ticket.status==="open","ticket_closed",byte,"车票已经结束办理");
    const current=progress(ticket);
    const coupon=ticket.itinerary[current];
    check(coupon&&coupon.segment.trip===event.trip&&coupon.from===event.stop,"coupon",byte,"车次或上车站点与票段不一致");
    if(current>0){
      const previous=ticket.itinerary[current-1];
      const wait=this.schedule.stop(event.stop).minimum+(coupon.transfer?.minutes??0);
      check(previous.state==="boarded"&&previous.arrive+wait<=event.at,"transfer_time",byte,"当前乘客尚未完成上一段换乘");
    }else{
      check(ticket.issued<=event.at,"boarding_time",byte,"上车不能早于出票");
    }
    check(event.at<=coupon.depart,"boarding_time",byte,"核销晚于本班发车");
    check(!ticket.load.chairs||event.chairReady,"chair_unready",byte,"车载未确认可接收无障碍乘客");
    this.loads.apply({segment:coupon.segment,use:ticket.load},"board");
    const itinerary=setLeg(ticket,current,"boarded",event.at,event.point);
    const complete=itinerary.every(ride=>ride.state==="boarded");
    this.byId.set(ticket.id,{...ticket,itinerary,status:complete?"complete":"open",change:event.point});
  }

  recordHandover(event:HandoverSegment){
    const doc=this.handovers.submit(event);
    if(doc.complete) this.bridgePending();
  }

  recordStay(event:StayConfirmation,origin:Source){
    const byte=event.point.from;
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,byte);
    this.authorizeStay(origin,ticket,event.stop,event.trip,byte);
    this.stays.set(ticket.id,event);
    this.tryBridge(ticket,event);
  }

  recordCross(event:Crossing,origin:Source){
    const byte=event.point.from;
    check(origin.boarding.includes(event.trip),"onboard_source",byte,"该来源无权核销此原车贯通班次");
    this.advance(event.at,event.point);
    const ticket=this.get(event.ticket,byte);
    check(ticket.status!=="cancelled","ticket_closed",byte,"车票已经撤销");
    const stay:StayConfirmation={kind:"stay",ticket:ticket.id,trip:event.trip,stop:event.stop,
      at:event.at,chairReady:event.chairReady,point:event.point};
    this.stays.set(ticket.id,stay);
    this.tryBridge(ticket,stay);
  }

  private authorizeStay(origin:Source,ticket:Ticket,stop:string,eventTrip:string|null,byte:number){
    const relevant=new Set<string>();
    for(const coupon of ticket.itinerary){
      if(coupon.from===stop||coupon.to===stop) relevant.add(coupon.segment.trip);
    }
    if(eventTrip) relevant.add(eventTrip);
    const link=this.schedule.throughAt(stop).find(item=>relevant.has(item.fromTrip)||relevant.has(item.toTrip));
    const allowed=link
      ?origin.boarding.includes(link.fromTrip)||origin.boarding.includes(link.toTrip)
      :[...relevant].some(trip=>origin.boarding.includes(trip));
    check(allowed,"onboard_source",byte,"留车确认须由原车或转挂牌后车次的车载来源登记");
  }

  /** 交接单收齐后，为所有已有留车确认的票尝试跨班；材料未齐时保持待确认。 */
  private bridgePending(){
    for(const ticket of [...this.byId.values()]){
      const stay=this.stays.get(ticket.id);
      if(stay) this.tryBridge(ticket,stay);
    }
  }

  private findJunction(ticket:Ticket,stop:string){
    const index=progress(ticket);
    if(index>0){
      const previous=ticket.itinerary[index-1];
      const current=ticket.itinerary[index];
      if(previous.state==="boarded"&&current.from===stop){
        const link=this.schedule.throughFor(previous.segment.trip,current.segment.trip,stop);
        if(link) return {link,previous,current,index,dynamic:false as const};
      }
    }
    const last=[...ticket.itinerary].reverse().find(coupon=>coupon.state==="boarded");
    if(last&&last.to===stop){
      const link=this.schedule.throughAt(stop).find(item=>item.fromTrip===last.segment.trip);
      if(link) return {link,previous:last,current:null,index:-1,dynamic:true as const};
    }
    return null;
  }

  /**
   * 仅凭原车记录跨进下一班的总闸门：
   * 车辆交接材料（完整交接单）与乘客留车材料（stay）齐备，
   * 且原车已核销、时刻与无障碍资源满足、区间席位可用，才写入贯通票段。
   */
  private tryBridge(ticket:Ticket,stay:StayConfirmation){
    if(ticket.status==="cancelled"||this.bridges.has(ticket.id)) return;
    const junction=this.findJunction(ticket,stay.stop);
    if(!junction) return;
    const {link,previous,current,dynamic}=junction;
    const doc=link.doc?this.handovers.get(link.doc):
      this.handovers.match(link.vehicle,link.fromTrip,link.toTrip);
    if(!doc||!doc.complete) return;
    if(doc.vehicle!==link.vehicle||doc.fromTrip!==link.fromTrip||doc.toTrip!==link.toTrip) return;
    if(stay.stop!==link.hub) return;
    this.commitBridge(ticket,link,doc,stay,previous,current,dynamic,junction.index);
  }

  private commitBridge(ticket:Ticket,link:ThroughLink,doc:HandoverDoc,stay:StayConfirmation,
    previous:Coupon,current:Coupon|null,dynamic:boolean,currentIndex:number){
    const byte=stay.point.from;
    const hub=this.schedule.stop(link.hub,byte);
    const fromTrip=this.schedule.trip(link.fromTrip,byte);
    const toTrip=this.schedule.trip(link.toTrip,byte);
    const fromCall=fromTrip.calls.find(call=>call.stop===link.hub);
    const hubIndex=toTrip.calls.findIndex(call=>call.stop===link.hub);
    const toCall=toTrip.calls[hubIndex];
    check(fromCall&&hubIndex>=0,"through_hub_call",byte,"贯通衔接的枢纽经停登记无效");
    const earliest=fromCall.arrive+Math.max(hub.minimum,link.dwell);
    check(stay.at>=earliest,"through_time",byte,"留车确认早于原车到达枢纽并完成转挂牌");
    check(stay.at<=toCall.depart,"through_depart",byte,"留车跨班晚于接手线路发车，须改用换乘方案");
    check(!ticket.load.chairs||stay.chairReady,"chair_unready",byte,"接手车辆未确认可接收无障碍乘客");
    const meta:ThroughMeta={link:link.id,vehicle:link.vehicle,doc:doc.id,stay:stay.point,handover:doc.points};
    const itinerary=[...ticket.itinerary];
    let segment:Leg;
    let continuationFare=0;
    if(!dynamic&&current){
      segment=current.segment;
      check(current.segment.trip===link.toTrip&&current.from===link.hub,"through_coupon",byte,"待续乘票段与贯通登记不一致");
      this.loads.apply({segment,use:ticket.load},"board");
      itinerary[currentIndex]={...current,state:"boarded",usedAt:stay.at,evidence:stay.point,through:meta};
    }else{
      let lastIndex=toTrip.calls.length-1;
      const destinationIndex=toTrip.calls.findIndex((call,i)=>i>hubIndex&&call.stop===ticket.destination);
      if(destinationIndex>0) lastIndex=destinationIndex;
      const end=toTrip.calls[lastIndex];
      segment={trip:link.toTrip,first:hubIndex,last:lastIndex};
      check(this.loads.fits(segment,ticket.load),"capacity",byte,"接手班次没有可供原车续乘的席位");
      this.loads.apply({segment,use:ticket.load},"reserve");
      this.loads.apply({segment,use:ticket.load},"board");
      continuationFare=toTrip.fare;
      const ride:Ride={segment,from:link.hub,to:end.stop,depart:toCall.depart,arrive:end.arrive,
        fare:toTrip.fare,transfer:null};
      itinerary.push({...ride,state:"boarded",usedAt:stay.at,evidence:stay.point,through:meta});
    }
    const complete=itinerary.every(ride=>ride.state==="boarded");
    const updated:Ticket={...ticket,itinerary,status:complete?"complete":"open",change:stay.point,
      price:ticket.price+continuationFare};
    this.byId.set(ticket.id,updated);
    this.bridges.set(ticket.id,{ticket:ticket.id,link:link.id,vehicle:link.vehicle,hub:link.hub,doc:doc.id,
      fromTrip:link.fromTrip,toTrip:link.toTrip,at:stay.at,stay:stay.point,handover:doc.points,segment});
  }

  inspect(now:number){
    check(now>=this.clock,"event_time",0,"查询时间早于已接收的最后事件");
    return [...this.byId.values()].map(ticket=>{
      const index=progress(ticket);
      return {id:ticket.id,status:ticket.status,party:ticket.party,
        next:index<0?null:ticket.itinerary[index].segment.trip,
        noShow:ticket.status==="open"&&index>=0&&ticket.itinerary[index].depart<now};
    });
  }
}
