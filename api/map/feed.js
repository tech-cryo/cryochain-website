// GET /api/map/feed: signed public supply data for the supply map (SEN-162).
import { createMapHandler } from "../_lib/mapfeed.js";
export default createMapHandler("supply");
