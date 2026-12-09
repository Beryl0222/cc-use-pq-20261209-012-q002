/**
 * 线路交接（分段送达的车辆材料）查询入口。
 * 装配逻辑见 ../ride/handoff.js，闸门与贯通查询见 ./through.js。
 */
export {handoffStatus,handoff,handoverStatus} from "./through.js";
export {HandoverRegistry} from "../ride/handoff.js";
export type {HandoverDoc} from "../ride/handoff.js";
