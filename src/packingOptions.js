import { z } from "zod";

// MS 23.1 · MaterialsScript / Amorphous Cell / Construction.
// Missing keys stay absent so MS can select its own defaults.
const toggle = z.enum(["Yes", "No"]);
export const packOptionsSchema = z.object({
  OptimizeGeometry: toggle.optional().describe("Optimize the final structures."),
  CheckCloseContacts: toggle.optional().describe("Reject close contacts during construction."),
  CloseContactvdWScale: z.number().finite().min(0.01).max(1).optional().describe("Scale factor for close contacts, only with CheckCloseContacts=Yes."),
  CheckEnergies: toggle.optional().describe("Evaluate energy during construction."),
}).strict().refine(
  o => o.CloseContactvdWScale === undefined || o.CheckCloseContacts === "Yes",
  { path: ["CloseContactvdWScale"], message: "设置范德华半径缩放系数时须开启近接触检查（CheckCloseContacts = Yes）。" }
);
