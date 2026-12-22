// OPE-1296 — keeps this route's full-page skeleton now that /events itself
// no longer has a route-level loading.tsx (it streams its header first).
import { EventsListingLoading } from "../results-skeleton";

export default EventsListingLoading;
