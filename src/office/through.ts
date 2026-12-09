import {check,digest,type Point} from "../stream/table.js";
import {code,int,order} from "../stream/values.js";
import {minuteLimit,type ThroughLink} from "../network/timetable.js";
import {paths,type Plan} from "../network/paths.js";
import {type Load,type Leg} from "../ride/capacity.js";
import {type Coupon,type Ticket} from "../ride/tickets.js";
import type {Intake} from "./intake.js";

type Blocker={code:string;message:string};
type MaterialState="complete"|"partial"|"missing";

function blockers(list:Blocker[]){return list;}

function vehicleMaterial(data:Intake,link:ThroughLink){
  const registry=data.desk.tickets.handovers;
  const doc=link.doc?registry.get(link.doc):registry.match(link.vehicle,link.fromTrip,link.toTrip);
  const matched=doc&&doc.vehicle===link.vehicle&&doc.fromTrip===link.fromTrip&&doc.toTrip===link.toTrip?doc:null;
  const resolved=matched??(link.doc?registry.get(link.doc):null);
  const state:MaterialState=resolved?.complete?"complete":resolved?"partial":"missing";
  return {state,doc:resolved?.id??null,jurisdiction:resolved?.jurisdiction??null,
    parts:{have:resolved?.parts.length??0,total:resolved?.total??0},
    textSha256:resolved?digest(resolved.text):null,proof:resolved?.points??[]};
}

function contestedSegment(schedule:Intake["desk"]["schedule"],link:ThroughLink,targetStop?:string):{segment:Leg;target:string;hubIndex:number}{
  const trip=schedule.trip(link.toTrip);
  const hubIndex=trip.calls.findIndex(call=>call.stop===link.hub);
  check(hubIndex>=0,"through_hub_call",0,"接手车次未经过贯通枢纽");
  let lastIndex=hubIndex+1;
  if(targetStop){
    const found=trip.calls.findIndex((call,i)=>i>hubIndex&&call.stop===targetStop);
    if(found>hubIndex) lastIndex=found;
  }else{
    const destination=trip.calls[trip.calls.length-1];
    if(destination.stop!==link.hub) lastIndex=trip.calls.length-1;
  }
  return {segment:{trip:link.toTrip,first:hubIndex,last:lastIndex},target:trip.calls[lastIndex].stop,hubIndex};
}

function alternatives(data:Intake,link:ThroughLink,target:string,after:number,by:number,load:Load,limit=3):Plan[]{
  const schedule=data.desk.schedule;
  if(target===link.hub||after>=by) return [];
  return paths(schedule,data.desk.tickets.loads,{from:link.hub,to:target,after,by,load},limit);
}

export interface ClaimContext {
  link:ThroughLink;
  previous:Coupon;
  current:Coupon|null;
  currentIndex:number;
  dynamic:boolean;
}

/** 找出票号在某条贯通衔接上的全部接续位置（含已贯通与待确认）。 */
export function ticketJunctions(data:Intake,ticket:Ticket):ClaimContext[]{
  const schedule=data.desk.schedule;
  const result:ClaimContext[]=[];
  const itinerary=ticket.itinerary;
  for(let i=1;i<itinerary.length;i++){
    const previous=itinerary[i-1];
    const current=itinerary[i];
    const link=schedule.throughFor(previous.segment.trip,current.segment.trip,current.from);
    if(link) result.push({link,previous,current,currentIndex:i,dynamic:false});
  }
  if(!result.length){
    const last=[...itinerary].reverse().find(coupon=>coupon.state==="boarded");
    if(last){
      const link=schedule.throughAt(last.to).find(item=>item.fromTrip===last.segment.trip);
      if(link) result.push({link,previous:last,current:null,currentIndex:-1,dynamic:true});
    }
  }
  return result;
}

function evaluateClaim(data:Intake,ticket:Ticket,ctx:ClaimContext,now:number,until:number,targetOverride?:string){
  const schedule=data.desk.schedule;
  const {link,previous,current,dynamic}=ctx;
  const vehicle=vehicleMaterial(data,link);
  const stay=data.desk.tickets.stays.get(ticket.id)??null;
  const toTrip=schedule.trip(link.toTrip);
  const fromTrip=schedule.trip(link.fromTrip);
  const fromCall=fromTrip.calls.find(call=>call.stop===link.hub)!;
  const hub=schedule.stop(link.hub);
  const hubIndex=toTrip.calls.findIndex(call=>call.stop===link.hub);
  const toCall=toTrip.calls[hubIndex];
  const earliest=fromCall.arrive+Math.max(hub.minimum,link.dwell);
  const deadline=toCall.depart;
  const target=targetOverride??current?.to??
    (toTrip.calls.some((c,i)=>i>hubIndex&&c.stop===ticket.destination)?ticket.destination:toTrip.calls[toTrip.calls.length-1].stop);
  const {segment}=contestedSegment(schedule,link,target);
  const held=!dynamic&&current!==null;
  const room=data.desk.tickets.loads.room(segment);
  const bridged=Boolean(current?.through&&current.through.link===link.id)||data.desk.tickets.bridges.has(ticket.id);
  const list:Blocker[]=[];
  if(!bridged){
    if(vehicle.state==="missing") list.push({code:"vehicle_material",message:"车辆转挂牌交接材料尚未送达，不能凭原车记录跨班"});
    if(vehicle.state==="partial") list.push({code:"handover_partial",message:`线路交接分段未收齐（${vehicle.parts.have}/${vehicle.parts.total}）`});
    if(!stay||stay.stop!==link.hub) list.push({code:"stay_missing",message:"尚未取得该同行组在枢纽留车的有效确认"});
    if(previous.state!=="boarded"||!previous.evidence) list.push({code:"original_unboarded",message:"第一段原车核销记录缺失"});
    if(stay&&stay.stop===link.hub){
      if(stay.at<earliest) list.push({code:"through_time_early",message:"留车确认早于原车到达枢纽并完成转挂牌"});
      if(stay.at>deadline) list.push({code:"through_depart_passed",message:"留车跨班晚于接手线路发车，须改用换乘方案"});
    }
    if(now>deadline) list.push({code:"departure_passed",message:"查询时刻已过接手班次发车时刻，原车贯通不再可兑现"});
    if(ticket.load.chairs>0&&!(stay&&stay.chairReady)) list.push({code:"chair_unready",message:"接手车辆尚未确认辅助设备就绪"});
    if(!held&&!data.desk.tickets.loads.fits(segment,ticket.load)){
      list.push({code:"capacity",message:"接手班次出枢纽区间的剩余席位不足以容纳该同行组"});
    }
  }
  const after=Math.max(0,Math.min(now,minuteLimit-1));
  const by=Math.max(after+1,Math.min(until,minuteLimit));
  const switchTo=bridged?[]:alternatives(data,link,target,after,by,ticket.load,3);
  const acceptedSources=schedule.catalogue().sources
    .filter(s=>s.boarding.includes(link.fromTrip)||s.boarding.includes(link.toTrip))
    .map(s=>s.id).sort(order);
  return {
    ticket:ticket.id,party:ticket.party,places:ticket.load.places,chairs:ticket.load.chairs,ticketStatus:ticket.status,
    mode:dynamic?"segment_only":"planned",hub:link.hub,link:link.id,vehicle:link.vehicle,bridged,
    original:{trip:link.fromTrip,line:fromTrip.line,stop:link.hub,arrive:fromCall.arrive,depart:fromCall.depart,
      boarded:previous.state==="boarded",at:previous.usedAt,proof:previous.evidence},
    taking:{trip:link.toTrip,line:toTrip.line,stop:link.hub,depart:toCall.depart,arrive:toCall.arrive,target,segment},
    materials:{vehicle,passenger:{state:stay&&stay.stop===link.hub?"confirmed":"missing",
      at:stay?.at??null,chairReady:stay?stay.chairReady:null,proof:stay?.point??null}},
    capacity:{required:ticket.load,held,room},
    timing:{earliest,deadline,stayAt:stay?.at??null,queryAt:now},
    immediate:list.length===0,blockers:blockers(list),deadline,
    switchAfter:deadline,switchTo,acceptedSources
  };
}

function ticketView(ticket:Ticket){
  return {id:ticket.id,party:ticket.party,origin:ticket.origin,destination:ticket.destination,
    issued:ticket.issued,deadline:ticket.deadline,load:ticket.load,price:ticket.price,status:ticket.status,
    itinerary:ticket.itinerary.map(coupon=>({trip:coupon.segment.trip,first:coupon.segment.first,last:coupon.segment.last,
      from:coupon.from,to:coupon.to,departure:coupon.depart,arrival:coupon.arrive,state:coupon.state,
      usedAt:coupon.usedAt,through:coupon.through??null,proof:coupon.evidence}))};
}

export interface ThroughOptions{ticket?:string;stop?:string;at?:number;until?:number;}

export type ClaimVerdict=ReturnType<typeof evaluateClaim>;
export type TicketThroughResult={
  mode:"ticket";at:number;until:number;fault:Intake["fault"];
  ticket:ReturnType<typeof ticketView>;junctions:ClaimVerdict[];
};
export type LinkThroughRow={
  id:string;hub:string;vehicle:string;dwell:number;doc:string|null;
  fromTrip:string;fromLine:string;toTrip:string;toLine:string;
  vehicleMaterial:ReturnType<typeof vehicleMaterial>;
  claims:ClaimVerdict[];claimCount:number;readyCount:number;bridgedCount:number;
};
export type LinksThroughResult={
  mode:"links";at:number;until:number;stop:string|null;fault:Intake["fault"];links:LinkThroughRow[];
};
export type ThroughResult=TicketThroughResult|LinksThroughResult;

/** 车上与售票台共用的原车贯通查询：按票给闸门结论，或按衔接登记给全部主张。 */
export function throughQuery(data:Intake,options:ThroughOptions={}):ThroughResult{
  const now=options.at??data.desk.tickets.currentTime;
  const until=options.until??minuteLimit;
  check(Number.isInteger(now)&&now>=0&&now<=minuteLimit,"query_time",0,"查询时刻超出范围");
  check(Number.isInteger(until)&&until>now&&until<=minuteLimit,"query_window",0,"查询时限无效");
  if(options.ticket){
    const ticket=data.desk.tickets.get(code(options.ticket));
    const junctions=ticketJunctions(data,ticket).map(ctx=>evaluateClaim(data,ticket,ctx,now,until));
    return {mode:"ticket",at:now,until,fault:data.fault,ticket:ticketView(ticket),junctions};
  }
  const links=data.desk.schedule.throughLinks.filter(link=>!options.stop||link.hub===options.stop);
  const rows:LinkThroughRow[]=links.map(link=>{
    const vehicle=vehicleMaterial(data,link);
    const claims=[...data.desk.tickets.byId.values()]
      .map(ticket=>({ticket,ctx:ticketJunctions(data,ticket).find(ctx=>ctx.link.id===link.id)}))
      .filter((row):row is {ticket:Ticket;ctx:ClaimContext}=>Boolean(row.ctx))
      .map(row=>evaluateClaim(data,row.ticket,row.ctx,now,until));
    return {id:link.id,hub:link.hub,vehicle:link.vehicle,dwell:link.dwell,doc:link.doc,
      fromTrip:link.fromTrip,fromLine:data.desk.schedule.trip(link.fromTrip).line,
      toTrip:link.toTrip,toLine:data.desk.schedule.trip(link.toTrip).line,
      vehicleMaterial:vehicle,claims,
      claimCount:claims.length,readyCount:claims.filter(c=>c.immediate).length,
      bridgedCount:claims.filter(c=>c.bridged).length};
  });
  return {mode:"links",at:now,until,stop:options.stop??null,fault:data.fault,links:rows};
}

/** 取票号维度的贯通结论（测试与车上终端共用）。 */
export function ticketThrough(data:Intake,ticket:string,options:Omit<ThroughOptions,"ticket">={}):TicketThroughResult{
  const result=throughQuery(data,{...options,ticket});
  check(result.mode==="ticket","through_mode",0,"票号查询未返回票维度结论");
  return result;
}

/** 取衔接登记维度的贯通总览（售票台共用）。 */
export function linksThrough(data:Intake,options:Omit<ThroughOptions,"ticket">={}):LinksThroughResult{
  const result=throughQuery(data,options);
  check(result.mode==="links","through_mode",0,"衔接查询未返回链接维度结论");
  return result;
}

/** 线路交接分段装配状态；交接未收齐不影响主运营包中已有凭据的核对。 */
export function handoffStatus(data:Intake){
  const docs=data.desk.tickets.handovers.list().map(doc=>({
    id:doc.id,jurisdiction:doc.jurisdiction,vehicle:doc.vehicle,fromTrip:doc.fromTrip,toTrip:doc.toTrip,
    total:doc.total,parts:doc.parts.length,complete:doc.complete,
    textLength:Array.from(doc.text).length,sha256:digest(doc.text),
    first:doc.points[0]??null,last:doc.points[doc.points.length-1]??null,proof:doc.points
  }));
  return {documents:docs.length,complete:docs.filter(doc=>doc.complete).length,
    allComplete:docs.length>0&&docs.every(doc=>doc.complete),docs,
    credentials:{tickets:data.desk.tickets.byId.size,receipts:data.desk.history().length,
      inputSha256:data.sha256,verifiable:true},
    input:{length:data.length,sha256:data.sha256},fault:data.fault};
}

export interface CounterDemand{from:string;to:string;after:number;by:number;places:number;chairs:number;}
export interface SeatRequest{
  at?:number;until?:number;link?:string;hub?:string;fromTrip?:string;toTrip?:string;
  ticket?:string;load?:Load;throughTarget?:string;counter?:CounterDemand;limit:number;
}

function optTime(value:unknown,fallback:number,min=0,max=minuteLimit){
  if(value===undefined||value===null) return fallback;
  return int(value,min,max);
}

export function seatRequest(raw:unknown):SeatRequest{
  check(raw!==null&&typeof raw==="object"&&!Array.isArray(raw),"shape",0,"争席请求须为对象");
  const value=raw as Record<string,unknown>;
  const load=value.load===undefined?undefined:parseLoad(value.load);
  let counter:CounterDemand|undefined;
  if(value.counter!==undefined&&value.counter!==null){
    const c=value.counter as Record<string,unknown>;
    check(c!==null&&typeof c==="object"&&!Array.isArray(c),"shape",0,"枢纽购票请求须为对象");
    const places=c.places===undefined?1:int(c.places,1,30);
    const chairs=c.chairs===undefined?0:int(c.chairs,0,places);
    const after=optTime(c.after,0);
    const by=optTime(c.by,minuteLimit);
    check(after<by,"journey_bounds",0,"枢纽购票的时刻窗口无效");
    counter={from:code(c.from),to:code(c.to),after,by,places,chairs};
  }
  return {at:value.at===undefined?undefined:int(value.at,0,minuteLimit),
    until:value.until===undefined?undefined:int(value.until,1,minuteLimit),
    link:value.link===undefined?undefined:code(value.link),
    hub:value.hub===undefined?undefined:code(value.hub),
    fromTrip:value.fromTrip===undefined?undefined:code(value.fromTrip),
    toTrip:value.toTrip===undefined?undefined:code(value.toTrip),
    ticket:value.ticket===undefined?undefined:code(value.ticket),
    load,throughTarget:value.throughTarget===undefined?undefined:code(value.throughTarget),
    counter,limit:value.limit===undefined?3:int(value.limit,1,20)};
}

function parseLoad(raw:unknown):Load{
  const value=raw as Record<string,unknown>;
  check(value!==null&&typeof value==="object"&&!Array.isArray(value),"shape",0,"席位需求须为对象");
  const places=int(value.places,1,30);
  const chairs=int(value.chairs??0,0,places);
  return {places,chairs};
}

/**
 * 最后一席仲裁：车内续乘主张与枢纽独立购票分别给出
 * 能否立即兑现、阻塞材料/容量、截止时刻与换乘备选。
 */
export function seatArbitration(data:Intake,request:SeatRequest){
  const schedule=data.desk.schedule;
  const now=request.at??data.desk.tickets.currentTime;
  const until=request.until??minuteLimit;
  let link:ThroughLink|null=null;
  if(request.link) link=schedule.through(request.link);
  else if(request.hub&&request.fromTrip&&request.toTrip){
    link=schedule.throughFor(request.fromTrip,request.toTrip,request.hub);
  }else if(request.ticket){
    const ticket=data.desk.tickets.get(request.ticket);
    link=ticketJunctions(data,ticket)[0]?.link??null;
  }
  check(link,"through_unknown",0,"无法确定最后一席对应的原车贯通衔接");
  const ticket=request.ticket?data.desk.tickets.get(request.ticket):null;
  const throughLoad:Load=request.load??ticket?.load??{places:1,chairs:0};
  const target=request.throughTarget??(ticket&&schedule.trip(link.toTrip).calls.some((c,i)=>
    i>schedule.trip(link.toTrip).calls.findIndex(x=>x.stop===link!.hub)&&c.stop===ticket.destination)?ticket.destination:undefined);
  const {segment,target:contestedTarget,hubIndex}=contestedSegment(schedule,link,target);
  const room=data.desk.tickets.loads.room(segment);
  const intervalRows=data.desk.tickets.loads.report(schedule.trip(link.toTrip))
    .map((row,i)=>({index:i,...row}))
    .filter(row=>row.index>=hubIndex&&row.index<segment.last);

  let through:ReturnType<typeof evaluateClaim>|null=null;
  let throughHeld=false;
  if(ticket){
    const contexts=ticketJunctions(data,ticket);
    const matched=contexts.find(item=>item.link.id===link!.id);
    const fallback=matched??(()=>{
      const last=[...ticket.itinerary].reverse().find(coupon=>coupon.state==="boarded");
      return last?{link,previous:last,current:null,currentIndex:-1,dynamic:true as const}:null;
    })();
    check(fallback,"through_junction",0,"该票在指定贯通衔接上没有已核销的原车记录");
    through=evaluateClaim(data,ticket,fallback,now,until,contestedTarget);
    throughHeld=fallback.dynamic===false;
  }
  const throughDemand=throughHeld?0:throughLoad.places;
  const throughChairsDemand=throughHeld?0:throughLoad.chairs;

  let counter:null|{demand:CounterDemand;immediate:boolean;blockers:Blocker[];plans:Plan[];deadline:number} = null;
  let counterPlans:Plan[]=[];
  if(request.counter){
    const c=request.counter;
    const blockersList:Blocker[]=[];
    counterPlans=paths(schedule,data.desk.tickets.loads,{from:c.from,to:c.to,after:c.after,by:c.by,
      load:{places:c.places,chairs:c.chairs}},request.limit);
    if(!counterPlans.length){
      const sameHub=c.from===link.hub&&c.to===contestedTarget;
      if(sameHub&&!data.desk.tickets.loads.fits(segment,{places:c.places,chairs:c.chairs})){
        blockersList.push({code:"capacity",message:"枢纽购票所需区间席位不足"});
      }else{
        blockersList.push({code:"route_unavailable",message:"在请求时刻与时限内没有满足人数、无障碍与换乘时间的路线"});
      }
    }
    counter={demand:c,immediate:counterPlans.length>0,blockers:blockersList,plans:counterPlans,deadline:c.by};
  }
  const counterDemand=request.counter?.places??0;
  const counterChairsDemand=request.counter?.chairs??0;
  const racePlaces=Boolean(request.counter&&through&&!through.bridged&&
    room.places<throughDemand+counterDemand&&(throughDemand>0||counterDemand>0));
  const raceChairs=Boolean(request.counter&&through&&!through.bridged&&
    room.chairs<throughChairsDemand+counterChairsDemand);
  const throughFirst=through?{
    honorsThrough:through.immediate,
    remainingRoom:{places:room.places-throughDemand,chairs:room.chairs-throughChairsDemand},
    counterImmediateAfter:request.counter?
      room.places-throughDemand>=counterDemand&&room.chairs-throughChairsDemand>=counterChairsDemand:null,
  }:null;
  const counterFirst=request.counter?{
    honorsCounter:counter?.immediate===true,
    remainingRoom:{places:room.places-counterDemand,chairs:room.chairs-counterChairsDemand},
    throughImmediateAfter:through?
      (throughHeld||(room.places-counterDemand>=throughDemand&&room.chairs-counterChairsDemand>=throughChairsDemand))&&
      through.materials.vehicle.state==="complete"&&through.materials.passenger.state==="confirmed":false,
  }:null;
  const throughAlternatives=through?.switchTo??[];
  const counterAlternatives=counter&&!counter.immediate?
    paths(schedule,data.desk.tickets.loads,{from:request.counter!.from,to:request.counter!.to,
      after:now,by:minuteLimit,load:{places:request.counter!.places,chairs:request.counter!.chairs}},request.limit):[];
  return {
    at:now,fault:data.fault,
    contested:{link:link.id,hub:link.hub,vehicle:link.vehicle,fromTrip:link.fromTrip,toTrip:link.toTrip,
      segment,target:contestedTarget,capacity:{places:schedule.trip(link.toTrip).places,chairs:schedule.trip(link.toTrip).chairs},
      room,intervals:intervalRows},
    through,
    counter:counter?{...counter,alternatives:counterAlternatives}:null,
    race:{places:racePlaces,chairs:raceChairs,free:room,
      demand:{through:throughLoad,counter:request.counter?{places:counterDemand,chairs:counterChairsDemand}:null,
        throughHeld}},
    ordering:{
      rule:"两类主张都按实际记录到达顺序占用席位：留车材料齐备并完成跨班即占用原车接续席位；枢纽出票按正常预留占用。最后一席被一方即时兑现后，另一方只能改走换乘方案。",
      throughFirst,counterFirst
    },
    alternatives:{through:throughAlternatives,counter:counterPlans.length?counterPlans:counterAlternatives}
  };
}

export interface ContinuationWindow{from:number;until:number;}

/** 下车后分开核查：原车贯通旅客与普通换车旅客的人数、辅助席位与分段费用。 */
export function continuations(data:Intake,from=0,until=minuteLimit){
  int(from,0,minuteLimit);
  int(until,from+1,minuteLimit);
  const schedule=data.desk.schedule;
  const throughRows:Record<string,unknown>[]=[];
  const transferRows:Record<string,unknown>[]=[];
  for(const ticket of data.desk.tickets.byId.values()){
    const itinerary=ticket.itinerary;
    for(let i=0;i<itinerary.length;i++){
      const coupon=itinerary[i];
      if(coupon.state!=="boarded"||coupon.usedAt===null||coupon.usedAt<from||coupon.usedAt>=until) continue;
      if(coupon.through){
        const meta=coupon.through;
        const bridge=data.desk.tickets.bridges.get(ticket.id);
        const link=schedule.through(meta.link);
        const previous=itinerary[i-1];
        throughRows.push({
          ticket:ticket.id,party:ticket.party,hub:link.hub,vehicle:meta.vehicle,doc:meta.doc,
          originalTrip:bridge?.fromTrip??link.fromTrip,
          originalLine:previous?schedule.trip(previous.segment.trip).line:schedule.trip(link.fromTrip).line,
          takingTrip:coupon.segment.trip,takingLine:schedule.trip(coupon.segment.trip).line,
          from:coupon.from,to:coupon.to,crossedAt:coupon.usedAt,
          passengers:ticket.load.places,chairs:ticket.load.chairs,
          fareOriginal:previous?.fare??0,fareTaking:coupon.fare,
          proof:coupon.evidence,stayProof:meta.stay,handoverProof:meta.handover
        });
      }else if(i>0){
        const previous=itinerary[i-1];
        if(previous.state==="boarded"){
          const wait=schedule.stop(coupon.from).minimum+(coupon.transfer?.minutes??0);
          transferRows.push({
            ticket:ticket.id,party:ticket.party,hub:coupon.from,
            previousTrip:previous.segment.trip,previousLine:schedule.trip(previous.segment.trip).line,
            nextTrip:coupon.segment.trip,nextLine:schedule.trip(coupon.segment.trip).line,
            boardedAt:coupon.usedAt,depart:coupon.depart,
            margin:coupon.depart-previous.arrive-wait,
            passengers:ticket.load.places,chairs:ticket.load.chairs,fareNext:coupon.fare,proof:coupon.evidence
          });
        }
      }
    }
  }
  const byTime=(a:Record<string,unknown>,b:Record<string,unknown>)=>
    Number(a.crossedAt??a.boardedAt)-Number(b.crossedAt??b.boardedAt)||
    order(String(a.ticket),String(b.ticket));
  throughRows.sort(byTime);
  transferRows.sort(byTime);
  const sum=(rows:Record<string,unknown>[],key:string)=>rows.reduce((n,row)=>n+Number(row[key]??0),0);
  return {
    from,until,fault:data.fault,
    through:{rows:throughRows,passengers:sum(throughRows,"passengers"),chairs:sum(throughRows,"chairs"),
      fareTaking:sum(throughRows,"fareTaking"),fareOriginal:sum(throughRows,"fareOriginal")},
    transfer:{rows:transferRows,passengers:sum(transferRows,"passengers"),chairs:sum(transferRows,"chairs"),
      fareNext:sum(transferRows,"fareNext")},
    totals:{throughPassengers:sum(throughRows,"passengers"),transferPassengers:sum(transferRows,"passengers"),
      throughChairs:sum(throughRows,"chairs"),transferChairs:sum(transferRows,"chairs")}
  };
}

// 命令词汇对应的入口别名，便于车上终端、售票台与核账脚本按同一能力调用。
export const through=throughQuery;
export const throughStatus=throughQuery;
export const queryThrough=throughQuery;
export const handoff=handoffStatus;
export const handoverStatus=handoffStatus;
export const seat=seatArbitration;
export const arbitrateSeat=seatArbitration;
export const lastSeat=seatArbitration;
export const lastSeatArbitration=seatArbitration;
export const continuationReport=continuations;
export const throughCounts=continuations;
export type {Point};
