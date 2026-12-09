/**
 * 原车贯通的乘车状态与跨班记录类型。
 * 闸门实现位于 ../ride/tickets.js，交接分段装配位于 ./handoff.js，
 * 查询与仲裁位于 ../office/through.js。
 */
export {HandoverRegistry} from "./handoff.js";
export type {HandoverDoc} from "./handoff.js";
export type {ThroughMeta,BridgeRecord,Coupon,Ticket} from "./tickets.js";
