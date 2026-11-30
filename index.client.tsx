import type { PluginCleanup } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import { ghosttyMessages } from "./client/i18n";
import { GHOSTTY_PLUGIN_ICON } from "./client/icon";
import { GhosttySettingsScreen } from "./client/settings-screen";
import { GhosttyTerminalPanel } from "./client/terminal-panel";

export default function contribute(client: PluginClientContext): PluginCleanup {
  const removePanel = client.addWorkspacePanel({
    id: "terminal",
    title: ghosttyMessages.message("panel.title"),
    icon: GHOSTTY_PLUGIN_ICON,
    locations: ["workspace"],
    Component: GhosttyTerminalPanel,
  });

  const removeCommand = client.addCommandCenterItem({
    id: "open-ghostty-terminal",
    title: ghosttyMessages.message("panel.openCommand"),
    icon: GHOSTTY_PLUGIN_ICON,
    keywords: ["ghostty", "terminal", "shell", "wasm", "gpu"],
    context: "workspace",
    onSelect(ctx) {
      ctx.openPanel("terminal");
    },
  });

  const removeSettings = client.addSettingsScreen({
    id: "settings",
    title: ghosttyMessages.message("panel.settingsTitle"),
    icon: GHOSTTY_PLUGIN_ICON,
    Component: GhosttySettingsScreen,
  });

  return () => {
    void removeSettings();
    void removeCommand();
    void removePanel();
  };
}
