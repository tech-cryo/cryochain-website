// GET /api/map/fleet: signed public trucks and jobs for the supply map (SEN-162).
import { createMapHandler } from "../_lib/mapfeed.js";
export default createMapHandler("fleet");
