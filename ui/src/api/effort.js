import { apiRequest, invalidateCache } from "./client.js";

/** Current model effort: { effort, default, levels: [{ id, label, summary, description }] }. */
export function getEffort({ signal } = {}) {
  return apiRequest("/api/effort", { signal });
}

/** Choose the default effort ("low" | "medium" | "high" | "xhigh") for reasoning models; a request that names its own effort keeps it. */
export async function setEffort(effort) {
  const result = await apiRequest("/api/effort", { method: "PUT", body: { effort }, retries: 0 });
  invalidateCache();
  return result;
}
