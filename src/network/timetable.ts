import {check,digest} from "../stream/table.js";
import {code,int,list,name,order,shape,unique,text} from "../stream/values.js";
export const minuteLimit=10080;

export type Stop={id:string;label:string;stepFree:boolean;minimum:number};
export type Call={stop:string;arrive:number;depart:number};
export type Trip={id:string;line:string;places:number;chairs:number;fare:number;calls:Call[]};
export type Walk={from:string;to:string;minutes:number;stepFree:boolean};
export type Source={id:string;dispatch:boolean;boarding:string[]};
export type Vehicle={id:string;label:string};
export type ThroughLink={
  id:string;hub:string;vehicle:string;fromTrip:string;toTrip:string;dwell:number;doc:string|null;
};

function bool(value:unknown){
  check(typeof value==="boolean","boolean",0,"通达或权限标志必须是布尔值");
  return value;
}

function stop(value:unknown):Stop{
  const s=shape(value,["id","label","stepFree","minimum"]);
  return {id:code(s.id),label:name(s.label),stepFree:bool(s.stepFree),minimum:int(s.minimum,0,60)};
}

function call(value:unknown):Call{
  const c=shape(value,["stop","arrive","depart"]);
  const arrive=int(c.arrive,0,minuteLimit);
  return {stop:code(c.stop),arrive,depart:int(c.depart,arrive,minuteLimit)};
}

function trip(value:unknown,stops:Map<string,Stop>):Trip{
  const t=shape(value,["id","line","places","chairs","fare","calls"]);
  const calls=list(t.calls,32).map(call);
  check(calls.length>=2,"calls",0,"班车至少有两个站");
  unique(calls,c=>c.stop,"repeated_stop");
  for(const [i,stop] of calls.entries()){
    check(stops.has(stop.stop),"unknown_stop",0,"班车经过未登记的站点");
    if(i>0) check(calls[i-1].depart<stop.arrive,"timetable",0,"下一站到达必须晚于上站发车");
  }
  const places=int(t.places,1,150);
  return {id:code(t.id),line:code(t.line),places,chairs:int(t.chairs,0,places),fare:int(t.fare,0,10000),calls};
}

function path(value:unknown,stops:Map<string,Stop>):Walk{
  const row=shape(value,["from","to","minutes","stepFree"]);
  const from=code(row.from);
  const to=code(row.to);
  check(from!==to&&stops.has(from)&&stops.has(to),"walk_stops",0,"步行换乘站点无效");
  const stepFree=bool(row.stepFree);
  check(!stepFree||stops.get(from)!.stepFree&&stops.get(to)!.stepFree,"walk_access",0,"无障碍通道两端须可无障碍通行");
  return {from,to,minutes:int(row.minutes,1,90),stepFree};
}

function source(raw:unknown,trips:Map<string,Trip>):Source{
  const value=shape(raw,["id","dispatch","boarding"]);
  const boarding=list(value.boarding,240).map(x=>code(x));
  unique(boarding,k=>k,"boarding_duplicate");
  check(boarding.every(id=>trips.has(id)),"boarding_unknown",0,"车载来源引用未登记车次");
  return {id:code(value.id),dispatch:bool(value.dispatch),boarding:boarding.sort(order)};
}

function vehicle(raw:unknown):Vehicle{
  const value=raw as Record<string,unknown>;
  check(value!==null&&typeof value==="object"&&!Array.isArray(value),"shape",0,"车辆登记须为对象");
  const id=code(value.id??value.code);
  const label=name(value.label??value.name??id);
  return {id,label};
}

function pickArray(raw:Record<string,unknown>,keys:string[]):unknown[]{
  for(const key of keys){
    const value=raw[key];
    if(value!==undefined&&value!==null) return list(value,250);
  }
  return [];
}

function throughLink(raw:unknown):ThroughLink{
  const value=raw as Record<string,unknown>;
  check(value!==null&&typeof value==="object"&&!Array.isArray(value),"shape",0,"贯通登记须为对象");
  const id=code(value.id??value.link??value.code);
  const hub=code(value.hub??value.stop??value.station);
  const vehicleId=code(value.vehicle??value.vehicleId??value.car??value.carId);
  const fromTrip=code(value.fromTrip??value.from??value.oldTrip??value.originalTrip??value.sourceTrip);
  const toTrip=code(value.toTrip??value.to??value.newTrip??value.successorTrip??value.targetTrip);
  const dwellRaw=value.dwell??value.minutes??value.wait??value.minimum??0;
  const dwell=typeof dwellRaw==="number"?int(dwellRaw,0,60):digitsSafe(dwellRaw,0,60);
  const docRaw=value.doc??value.handover??value.handoverId??value.document??null;
  const doc=docRaw===null||docRaw===undefined?null:code(docRaw);
  return {id,hub,vehicle:vehicleId,fromTrip,toTrip,dwell,doc};
}

function digitsSafe(value:unknown,min:number,max:number){
  check(typeof value==="string"&&/^(?:0|[1-9]\d{0,3})$/u.test(value),"integer",0,"转挂牌停留分钟格式无效");
  return int(Number(value),min,max);
}

export interface Departure {
  trip:Trip;
  index:number;
}

export class Timetable {
  readonly festival:string;
  readonly hash:string;
  private readonly stops:Map<string,Stop>;
  private readonly trips:Map<string,Trip>;
  private readonly paths:Map<string,Walk>;
  private readonly sources:Map<string,Source>;
  private readonly vehicles:Map<string,Vehicle>;
  private readonly throughMap:Map<string,ThroughLink>;
  readonly throughLinks:ThroughLink[];
  private readonly departures=new Map<string,Departure[]>();
  private readonly walks=new Map<string,Walk[]>();

  constructor(raw:unknown){
    const conf=raw as Record<string,unknown>;
    check(conf!==null&&typeof conf==="object"&&!Array.isArray(conf),"shape",0,"需要班车登记对象");
    for(const key of ["festival","stops","trips","walks","sources"]){
      check(Object.hasOwn(conf,key),"fields",0,"登记项目与约定不一致");
    }
    this.festival=code(conf.festival);
    this.stops=unique(list(conf.stops,100).map(stop),v=>v.id,"stop_duplicate");
    this.trips=unique(list(conf.trips,240).map(v=>trip(v,this.stops)),v=>v.id,"trip_duplicate");
    this.paths=unique(list(conf.walks,400).map(v=>path(v,this.stops)),v=>v.from+"/"+v.to,"walk_duplicate");
    this.sources=unique(list(conf.sources,250).map(v=>source(v,this.trips)),v=>v.id,"source_duplicate");
    check(this.trips.size&&[...this.sources.values()].some(s=>s.dispatch),"dispatch_missing",0,"须登记车次和出票来源");
    this.vehicles=unique(pickArray(conf,["vehicles","cars","vehicleRegistry"]).map(vehicle),v=>v.id,"vehicle_duplicate");
    const links=unique(pickArray(conf,["throughs","throughLinks","through","links","throughServices"])
      .map(throughLink),v=>v.id,"through_duplicate");
    const pairKeys=new Set<string>();
    for(const link of links.values()){
      const hub=this.stops.get(link.hub);
      check(hub,"through_hub",0,"贯通登记的枢纽站点未登记");
      const from=this.trips.get(link.fromTrip);
      const to=this.trips.get(link.toTrip);
      check(from,"through_trip",0,"贯通登记引用了未登记的原线路车次");
      check(to,"through_trip",0,"贯通登记引用了未登记的接手线路车次");
      const fromCall=from.calls.find(c=>c.stop===link.hub);
      const toCall=to.calls.find(c=>c.stop===link.hub);
      check(fromCall&&toCall,"through_hub_call",0,"贯通枢纽必须同时是两段车次的经停站");
      check(fromCall.arrive+link.dwell<=toCall.depart,"through_time",0,"转挂牌停留时间超过两段在枢纽的衔接间隔");
      const pair=link.fromTrip+"/"+link.toTrip;
      check(!pairKeys.has(pair),"through_pair_duplicate",0,"同一对车次只能登记一条原车贯通衔接");
      pairKeys.add(pair);
      if(!this.vehicles.has(link.vehicle)) this.vehicles.set(link.vehicle,{id:link.vehicle,label:link.vehicle});
    }
    this.throughMap=links;
    this.throughLinks=[...links.values()].sort((a,b)=>order(a.id,b.id));
    for(const v of this.trips.values()){
      for(let index=0;index<v.calls.length-1;index++){
        const id=v.calls[index].stop;
        const available=this.departures.get(id)??[];
        available.push({trip:v,index});
        this.departures.set(id,available);
      }
    }
    for(const pool of this.departures.values()){
      pool.sort((a,b)=>a.trip.calls[a.index].depart-b.trip.calls[b.index].depart||order(a.trip.id,b.trip.id));
    }
    for(const v of this.paths.values()){
      const next=this.walks.get(v.from)??[];
      next.push(v);
      this.walks.set(v.from,next);
    }
    this.hash=digest(JSON.stringify(this.catalogue()));
  }

  catalogue(){
    const stable=<T extends {id:string}>(rows:Map<string,T>)=>[...rows.values()].sort((a,b)=>order(a.id,b.id));
    return {festival:this.festival,stops:stable(this.stops),trips:stable(this.trips),sources:stable(this.sources),
      vehicles:stable(this.vehicles),throughs:this.throughLinks,
      walks:[...this.paths.values()].sort((a,b)=>order(a.from+"/"+a.to,b.from+"/"+b.to))};
  }

  stop(id:string,at=0){
    const result=this.stops.get(id);
    check(result,"unknown_stop",at,"找不到该站点");
    return result;
  }

  trip(id:string,at=0){
    const result=this.trips.get(id);
    check(result,"unknown_trip",at,"找不到该车次");
    return result;
  }

  origin(id:string,at=0){
    const result=this.sources.get(id);
    check(result,"unknown_source",at,"找不到资料来源");
    return result;
  }

  vehicle(id:string,at=0){
    const result=this.vehicles.get(id);
    check(result,"unknown_vehicle",at,"找不到该车辆登记");
    return result;
  }

  through(id:string,at=0){
    const result=this.throughMap.get(id);
    check(result,"unknown_through",at,"找不到原车贯通登记");
    return result;
  }

  throughFor(fromTrip:string,toTrip:string,hub?:string):ThroughLink|null{
    return this.throughLinks.find(l=>l.fromTrip===fromTrip&&l.toTrip===toTrip&&(!hub||l.hub===hub))??null;
  }

  throughAt(hub:string):ThroughLink[]{
    return this.throughLinks.filter(l=>l.hub===hub);
  }

  walking(id:string){
    return this.walks.get(id)??[];
  }

  next(id:string,earliest:number){
    const items=this.departures.get(id)??[];
    let lo=0;
    let hi=items.length;
    while(lo<hi){
      const middle=Math.floor((lo+hi)/2);
      const {trip,index}=items[middle];
      if(trip.calls[index].depart<earliest) lo=middle+1;
      else hi=middle;
    }
    return items.slice(lo);
  }
}
