/**
 * What a new host can tick on a listing from the first day.
 *
 * Copied to each host when they join, not shared: a host may add their own, and
 * those must not turn up on anybody else's form. Icons are lucide's names and
 * are advisory, so a client that does not know one shows none.
 */
export const STARTING_AMENITIES = [
  { name: "Wi-Fi", icon: "wifi" },
  { name: "Air conditioning", icon: "air-vent" },
  { name: "Ceiling fan", icon: "fan" },
  { name: "Swimming pool", icon: "waves" },
  { name: "Beach access", icon: "palmtree" },
  { name: "Free parking", icon: "car" },
  { name: "Kitchen", icon: "utensils-crossed" },
  { name: "Washing machine", icon: "washing-machine" },
  { name: "TV", icon: "tv" },
  { name: "Hot water", icon: "shower-head" },
  { name: "Backup generator", icon: "zap" },
  { name: "Borehole water", icon: "droplet" },
  { name: "Security", icon: "shield-check" },
  { name: "Garden", icon: "trees" },
  { name: "Barbecue grill", icon: "flame" },
  { name: "Workspace", icon: "laptop" },
  { name: "Gym", icon: "dumbbell" },
  { name: "Housekeeping", icon: "sparkles" },
  { name: "Pets allowed", icon: "paw-print" },
  { name: "Family friendly", icon: "baby" },
] as const;
