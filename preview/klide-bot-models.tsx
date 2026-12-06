import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/monaspace-neon/400.css";
import "../src/styles/tokens.css";
import "../src/components/settings/settings.css";
import "../src/components/scheduled.css";
import "./klide-bot-models.css";
import { KlideBotDetail, useKlideBot } from "../src/components/missionControl/klideBot";
import { isFavModel, toggleFavModel } from "../src/favModels";
import type { ProviderModelMetadata } from "../src/ipc/aiProviders";
import type { BotSettings } from "../src/ipc/klideBot";

const provider = "openrouter";
const modelTrigger = 'button[aria-haspopup="listbox"]:not([title="Provider"])';
const favorites = [
  { id: "thinkingmachines/inkling-2-mini", contextLength: 1_048_576, inputPerMillion: 0.06, outputPerMillion: 0.24 },
  { id: "moonshotai/kimi-k3.1-pro", contextLength: 1_048_576, inputPerMillion: 0.253, outputPerMillion: 8.8 },
  { id: "minimax/minimax-m3.1-flash", contextLength: 1_048_576, inputPerMillion: 0.075, outputPerMillion: 0.3 },
  { id: "deepseek/deepseek-v4.1-flash-1017", contextLength: 1_048_576, inputPerMillion: 0.02, outputPerMillion: 0.2 },
  { id: "~deepseek/deepseek-pro-latest", contextLength: 1_048_576, inputPerMillion: 0.131, outputPerMillion: 4.4 },
] satisfies ProviderModelMetadata[];
const catalog = [...favorites.map(({ id }) => id), "deepseek/deepseek-v4.1-flash", "nvidia/nemotron-3-ultra-550b-a55b:free"];
let settings: BotSettings = {
  repo: "example/klide",
  answerInstalled: true,
  reviewInstalled: true,
  answerModel: `${provider}/${favorites[3].id}`,
  reviewModel: null,
  keyedProviders: [provider],
  appIdentity: true,
};

// Keep the real picker and bot controls on a local fixture.
Object.assign(window, {
  __TAURI_INTERNALS__: {
    invoke: async (command: string, args: { bot?: string; model?: string | null } = {}) => {
      switch (command) {
        case "klide_bot_settings": return settings;
        case "klide_bot_set_model":
          settings = { ...settings, [args.bot === "review" ? "reviewModel" : "answerModel"]: args.model ?? null };
          return settings;
        case "klide_bot_notify_get": return { available: false, enabled: false };
        case "ai_provider_models": return catalog;
        case "ai_provider_model_meta": return favorites;
        case "custom_provider_list": return [];
        default: throw new Error(`Unavailable in preview: ${command}`);
      }
    },
  },
});

for (const { id } of favorites) {
  if (!isFavModel(provider, id)) toggleFavModel(provider, id);
}

function Preview() {
  const bot = useKlideBot("/preview");
  const ready = bot.settings !== null;
  const pane = useRef<HTMLElement>(null);
  const [theme, setTheme] = useState(new URLSearchParams(location.search).get("theme") === "dark" ? "dark" : "klide-light");

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    if (ready) pane.current?.querySelector<HTMLButtonElement>(modelTrigger)?.click();
  }, [ready]);

  return (
    <main className="scheduled-page bot-model-preview">
      <header className="scheduled-header bot-model-preview-header">
        <h1 className="scheduled-mission-title">Scheduled</h1>
        <span>Model picker preview · Sample catalog and pricing</span>
        <label>
          Theme
          <select value={theme} onChange={(event) => {
            setTheme(event.target.value);
            const trigger = pane.current?.querySelector<HTMLButtonElement>(modelTrigger);
            if (trigger?.getAttribute("aria-expanded") === "false") trigger.click();
          }}>
            <option value="klide-light">Klide Light</option>
            <option value="dark">Midnight</option>
          </select>
        </label>
      </header>
      <section ref={pane} className="scheduled-pane scheduled-detail">
        <KlideBotDetail bot={bot} />
      </section>
    </main>
  );
}

createRoot(document.getElementById("root")!).render(<Preview />);
