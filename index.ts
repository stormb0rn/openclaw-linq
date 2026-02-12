import type { OpenClawPluginApi } from "openclaw/plugin-sdk";
import { emptyPluginConfigSchema } from "openclaw/plugin-sdk";
import { linqPlugin } from "./src/channel.js";
import { handleLinqWebhookRequest } from "./src/monitor.js";
import { setLinqRuntime } from "./src/runtime.js";

const plugin = {
  id: "linq",
  name: "Linq",
  description: "Linq channel plugin — iMessage, RCS & SMS via Linq cloud API",
  configSchema: emptyPluginConfigSchema(),
  register(api: OpenClawPluginApi) {
    setLinqRuntime(api.runtime);
    api.registerChannel({ plugin: linqPlugin });
    api.registerHttpHandler(handleLinqWebhookRequest);
  },
};

export default plugin;
