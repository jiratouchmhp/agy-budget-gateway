import type { PortalMeResponse } from '../../../api/client';

type Models = NonNullable<PortalMeResponse['effectiveAllowedModels']>;
export type ManualOs = 'unix' | 'windows' | 'jetbrains';

interface Input {
  gatewayUrl: string;
  /** The key that was just made. A placeholder stands in for it before that. */
  apiKey: string | undefined;
  models: Models;
}

const PLACEHOLDER_KEY = 'sk-agy-xxxxxxxxxxxxxxxxxxxxxxxx';

function byTier(models: Models) {
  const ids = (...tiers: string[]) => models.filter((m) => tiers.includes(m.tier)).map((m) => m.modelId);
  const all = models.map((m) => m.modelId);
  const flashLite = ids('flash_lite');
  const flash = ids('flash');
  const pro = ids('pro', 'frontier');
  const first = flash[0] ?? flashLite[0] ?? all[0] ?? 'gemini-4-hydrogen';
  return {
    all: all.length > 0 ? all : [first],
    first,
    tiers: {
      flashLite: flashLite.length > 0 ? flashLite : [first],
      flash: flash.length > 0 ? flash : [first],
      pro: pro.length > 0 ? pro : [all[all.length - 1] ?? first],
    },
  };
}

/** Commands that set a laptop up by hand. */
export function manualSetup({ gatewayUrl, apiKey = PLACEHOLDER_KEY, models }: Input): Record<ManualOs, { label: string; code: string }> {
  return {
    unix: {
      label: 'macOS / Linux',
      code: `bash client/setup/setup_laptop_unix.sh \\\n  --gateway-url "${gatewayUrl}" \\\n  --api-key "${apiKey}" \\\n  --profile ~/.zshrc`,
    },
    windows: {
      label: 'Windows',
      code: `.\\client\\setup\\setup_laptop_windows.ps1 \`\n  -GatewayUrl "${gatewayUrl}" \`\n  -ApiKey "${apiKey}"`,
    },
    jetbrains: {
      label: 'JetBrains / Zed',
      code: [
        `AGY_LLM_GATEWAY_URL=${gatewayUrl}`,
        `AGY_LLM_GATEWAY_API_KEY=${apiKey}`,
        'AGY_LLM_GATEWAY_WIRE_PROTOCOL=genai',
        `AGY_LLM_GATEWAY_MODELS=${byTier(models).all.join(',')}`,
      ].join('\n'),
    },
  };
}

/** The `config.json` that Antigravity reads. */
export function userConfig({ gatewayUrl, apiKey = PLACEHOLDER_KEY, models }: Input) {
  const { first, tiers } = byTier(models);
  return {
    gateway: { enabled: true, url: gatewayUrl, apiKey, wireProtocol: 'genai', routeWebFetch: false },
    models: {
      defaultModelId: first,
      list:
        models.length > 0
          ? models.map((m) => ({ modelId: m.modelId, displayName: m.displayName, provider: m.provider, supportsThinking: m.tier !== 'flash_lite' }))
          : [{ modelId: first, displayName: first, provider: 'google', supportsThinking: true }],
      tiers,
    },
  };
}
