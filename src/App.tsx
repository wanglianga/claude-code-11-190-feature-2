import { TabletApp } from "./ui/TabletApp";
import { AudienceApp } from "./ui/AudienceApp";

/**
 * Two independent documents share one entry:
 *   /                     tablet control page (讲解员)
 *   /?screen=audience     landscape audience-only projector page (观众屏)
 * `?audience` is accepted as an alias to match the sample fixture's convention.
 * Either page opens and boots on its own; the cast link is established with a
 * hello handshake whenever both are present in the same browser.
 */
export function App() {
  const params = new URLSearchParams(location.search);
  const isAudience = params.get("screen") === "audience" || params.has("audience");
  return isAudience ? <AudienceApp /> : <TabletApp />;
}
