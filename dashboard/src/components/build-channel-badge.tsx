import { Badge } from "@cloudflare/kumo/components/badge";
import { CHANNEL_INFO, isChannel } from "@remote/shared/releases";

export function BuildChannelBadge() {
  const stamp = document.documentElement.dataset.buildChannel;
  const channel = isChannel(stamp) ? stamp : "development";
  return <Badge className="shrink-0" variant={channel === "dev" ? "info" : "secondary"}>{CHANNEL_INFO[channel].label}</Badge>;
}
