import { RefreshCw, Server, Tag, Waypoints } from 'lucide-react';
import type { ReactNode } from 'react';
import type { ModelProvider, ModelTier, ModelWireProtocol } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { formatProviderLabel, pluralize } from '../../../utils/format';
import { ModelVendorIcon } from '../../icons/BrandIcons';
import { Card } from '../../ui/Card';
import { IconTile } from '../../ui/Chip';
import {
  EXTERNAL_UPSTREAM_PLACEHOLDERS,
  FORMAT_LABEL,
  TIERS,
  VERTEX_DEDICATED_REGIONS,
  VERTEX_MAAS_PROVIDERS,
  VERTEX_MAAS_REGIONS,
  defaultWireProtocolFor,
} from './constants';
import { suggestUniqueAlias } from './logic';
import { Field, PickMark, StepTitle, pickable } from './parts';
import { PresetPicker } from './PresetPicker';
import { ProviderKeyCard } from './ProviderKeyCard';
import type { ModelWizard } from './useModelWizard';

const MONO = 'ledger-input font-mono-tabular';
const FIELDS = 'grid grid-cols-1 gap-x-4 gap-y-3.5 sm:grid-cols-2';

const FORMAT_INFO = 'The way the gateway talks to the model. The right one is chosen with the provider.';
const PROJECT_INFO = 'The project that runs the model. The gateway signs in there with its own account, so no key is needed.';

function FormatSelect({
  id,
  testId,
  wizard,
  options,
}: {
  id: string;
  testId?: string;
  wizard: ModelWizard;
  options: readonly ModelWireProtocol[];
}) {
  return (
    <Field id={id} label="API format" info={FORMAT_INFO}>
      <select
        id={id}
        data-testid={testId}
        value={wizard.form.wireProtocol}
        onChange={(e) => wizard.setForm({ wireProtocol: e.target.value as ModelWireProtocol })}
        className="ledger-input"
      >
        {options.map((format) => (
          <option key={format} value={format}>
            {FORMAT_LABEL[format]}
          </option>
        ))}
      </select>
    </Field>
  );
}

function VendorSelect({
  id,
  wizard,
  options,
  onChange,
}: {
  id: string;
  wizard: ModelWizard;
  options: readonly ModelProvider[];
  onChange: (provider: ModelProvider) => void;
}) {
  return (
    <Field id={id} label="Provider">
      <div className="relative">
        <span aria-hidden="true" className="pointer-events-none absolute inset-y-0 left-2.5 grid place-items-center">
          <ModelVendorIcon provider={wizard.form.provider} size={15} />
        </span>
        <select
          id={id}
          value={wizard.form.provider}
          onChange={(e) => onChange(e.target.value as ModelProvider)}
          className="ledger-input pl-8"
        >
          {options.map((p) => (
            <option key={p} value={p}>
              {formatProviderLabel(p)}
            </option>
          ))}
        </select>
      </div>
    </Field>
  );
}

function ProjectAndRegion({
  wizard,
  projectId,
  regionId,
  regions,
}: {
  wizard: ModelWizard;
  projectId: string;
  regionId: string;
  regions: readonly string[];
}) {
  const { form, setForm } = wizard;
  return (
    <>
      <Field id={projectId} label="Google Cloud project" info={PROJECT_INFO}>
        <input
          id={projectId}
          data-testid={projectId}
          type="text"
          placeholder="my-project"
          value={form.vertexProject}
          onChange={(e) => setForm({ vertexProject: e.target.value })}
          className={MONO}
        />
      </Field>
      <Field id={regionId} label="Region" info="Most ready-made models answer from global. Choose a region when your data has to stay there.">
        <select
          id={regionId}
          data-testid={regionId}
          value={form.vertexLocation}
          onChange={(e) => setForm({ vertexLocation: e.target.value })}
          className={MONO}
        >
          {Array.from(new Set([...regions, form.vertexLocation]))
            .filter(Boolean)
            .map((region) => (
              <option key={region} value={region}>
                {region}
              </option>
            ))}
        </select>
      </Field>
    </>
  );
}

/** What people see and type: the name, the model ID and the tier. */
function NameCard({
  wizard,
  ids,
  placeholders,
}: {
  wizard: ModelWizard;
  ids: { name: string; model: string; tier: string };
  placeholders: { name: string; model: string };
}) {
  const { form, setForm, setModelId, duplicate, pickedTwice, existingModels } = wizard;
  let note: ReactNode = null;
  if (duplicate) {
    const free = suggestUniqueAlias(form.modelId, existingModels);
    note = (
      <p role="status" className="flex flex-wrap items-center gap-x-1.5 font-medium text-bad">
        Already in the catalog.
        <button
          type="button"
          onClick={() => setModelId(free)}
          className="min-h-10 font-semibold break-all text-plot underline underline-offset-2 hover:text-plot-hover sm:min-h-0"
        >
          Use {free}
        </button>
      </p>
    );
  } else if (pickedTwice) {
    note = `${pickedTwice} is already in the catalog, so this one gets its own ID.`;
  }
  return (
    <Card icon={Tag} title="Name" className="[--i:1]">
      <div className={FIELDS}>
        <Field id={ids.name} label="Name people see">
          <input
            id={ids.name}
            data-testid="wiz-display-name"
            type="text"
            placeholder={placeholders.name}
            value={form.displayName}
            onChange={(e) => setForm({ displayName: e.target.value })}
            className="ledger-input"
          />
        </Field>
        <Field
          id={ids.tier}
          label="Tier"
          info="Groups models by price and ability. Budgets and the cheaper model use it."
        >
          <select
            id={ids.tier}
            value={form.tier}
            onChange={(e) => setForm({ tier: e.target.value as ModelTier })}
            className="ledger-input"
          >
            {TIERS.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </Field>
        <Field
          id={ids.model}
          label="Model ID"
          info="The ID that Antigravity and laptops use to ask for this model."
          note={note}
          className="sm:col-span-2"
        >
          <input
            id={ids.model}
            data-testid="wiz-model-id"
            type="text"
            spellCheck={false}
            aria-invalid={duplicate || undefined}
            placeholder={placeholders.model}
            value={form.modelId}
            onChange={(e) => setModelId(e.target.value)}
            className={cn(MONO, duplicate && 'border-bad-fill')}
          />
        </Field>
      </div>
    </Card>
  );
}

function GardenFields({ wizard }: { wizard: ModelWizard }) {
  const { form, setForm } = wizard;
  return (
    <>
      <PresetPicker wizard={wizard} />
      <NameCard
        wizard={wizard}
        ids={{ name: 'wiz-display-name', model: 'wiz-model-id', tier: 'wiz-tier-maas' }}
        placeholders={{ name: 'Claude Sonnet 5.5', model: 'claude-sonnet-5-5' }}
      />
      <Card icon={Waypoints} title="Connection" className="[--i:2]">
        <div className={FIELDS}>
          <Field
            id="wiz-upstream-model"
            label="Model ID in Vertex AI"
            info="Starts with vertex_ai/, for example vertex_ai/gemini-4-neon or vertex_ai/deepseek-ai/deepseek-r1-0528-maas."
            className="sm:col-span-2"
          >
            <input
              id="wiz-upstream-model"
              data-testid="wiz-upstream-model"
              type="text"
              spellCheck={false}
              placeholder="vertex_ai/claude-sonnet-5-5"
              value={form.upstreamModelId}
              onChange={(e) => setForm({ upstreamModelId: e.target.value })}
              className={MONO}
            />
          </Field>
          <ProjectAndRegion
            wizard={wizard}
            projectId="wiz-vertex-project"
            regionId="wiz-vertex-location"
            regions={VERTEX_MAAS_REGIONS}
          />
          <VendorSelect
            id="wiz-provider-maas"
            wizard={wizard}
            options={VERTEX_MAAS_PROVIDERS}
            onChange={(provider) =>
              setForm({ provider, wireProtocol: defaultWireProtocolFor('vertex_model_garden_maas', provider) })
            }
          />
          <FormatSelect id="wiz-wire-maas" wizard={wizard} options={['genai', 'anthropic', 'openai']} />
        </div>
      </Card>
    </>
  );
}

function EndpointFields({ wizard }: { wizard: ModelWizard }) {
  const { form, setForm, sources, chooseEndpoint } = wizard;
  const { endpoints, discovering, discover } = sources;
  return (
    <>
      <Card
        icon={Server}
        title="Endpoint"
        finding={endpoints.length > 0 ? `**${pluralize(endpoints.length, 'endpoint')}** found in your project.` : null}
        action={
          <button
            type="button"
            data-testid="btn-discover-model-garden"
            disabled={discovering}
            onClick={() => void discover(form.vertexProject, form.vertexLocation, true)}
            className="ledger-btn-secondary ledger-btn-sm"
          >
            <RefreshCw
              className={cn('size-3.5', discovering && 'animate-spin')}
              strokeWidth={1.75}
              aria-hidden="true"
            />
            {discovering ? 'Looking…' : 'Find endpoints'}
          </button>
        }
      >
        {endpoints.length > 0 ? (
          <div className="mb-4 grid grid-cols-1 gap-2 sm:grid-cols-2">
            {endpoints.map((ep) => {
              const selected = form.vertexEndpointId.trim() === ep.endpointId;
              return (
                <button
                  key={ep.resourceName}
                  type="button"
                  aria-pressed={selected}
                  data-testid={`dedicated-ep-${ep.endpointId}`}
                  onClick={() => chooseEndpoint(ep)}
                  className={cn('flex min-w-0 items-center gap-2.5 p-2.5', pickable(selected))}
                >
                  <IconTile icon={Server} size="sm" className={selected ? 'bg-card!' : undefined} />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-small font-semibold text-secondary-ink">{ep.displayName}</span>
                    <span className="block truncate text-caption text-muted">
                      {ep.location}, {pluralize(ep.deployedModelsCount, 'model')}, ID {ep.endpointId}
                    </span>
                  </span>
                  <PickMark selected={selected} />
                </button>
              );
            })}
          </div>
        ) : null}
        <div className={FIELDS}>
          <Field
            id="wiz-endpoint-id"
            label="Endpoint ID"
            info="The number of the endpoint, or its full name: projects/…/locations/…/endpoints/…"
            className="sm:col-span-2"
          >
            <input
              id="wiz-endpoint-id"
              data-testid="wiz-endpoint-id"
              type="text"
              spellCheck={false}
              placeholder="1234567890123456789"
              value={form.vertexEndpointId}
              onChange={(e) => setForm({ vertexEndpointId: e.target.value })}
              className={MONO}
            />
          </Field>
          <ProjectAndRegion
            wizard={wizard}
            projectId="wiz-dedicated-project"
            regionId="wiz-dedicated-location"
            regions={VERTEX_DEDICATED_REGIONS}
          />
          <VendorSelect
            id="wiz-dedicated-provider"
            wizard={wizard}
            options={[...VERTEX_MAAS_PROVIDERS, 'custom_openai']}
            onChange={(provider) => setForm({ provider })}
          />
          <FormatSelect
            id="wiz-dedicated-wire"
            testId="wiz-dedicated-wire"
            wizard={wizard}
            options={['openai', 'genai']}
          />
          <Field
            id="wiz-dedicated-upstream"
            label="Model name on the endpoint"
            optional
            info="Only needed when the endpoint serves more than one model."
            className="sm:col-span-2"
          >
            <input
              id="wiz-dedicated-upstream"
              type="text"
              spellCheck={false}
              placeholder="meta-llama/Llama-4-Scout"
              value={form.upstreamModelId}
              onChange={(e) => setForm({ upstreamModelId: e.target.value })}
              className={MONO}
            />
          </Field>
        </div>
      </Card>
      <NameCard
        wizard={wizard}
        ids={{ name: 'wiz-dedicated-display', model: 'wiz-dedicated-model-id', tier: 'wiz-dedicated-tier' }}
        placeholders={{ name: 'Llama 4, tuned', model: 'llama-4-custom-ft' }}
      />
    </>
  );
}

function ExternalFields({ wizard }: { wizard: ModelWizard }) {
  const { form, setForm, credential } = wizard;
  const addressNeeded =
    (form.provider === 'azure_openai' || form.provider === 'custom_openai') && !credential?.apiBase;
  return (
    <>
      <ProviderKeyCard wizard={wizard} />
      <Card icon={Waypoints} title="Connection" className="[--i:1]">
        <div className={FIELDS}>
          <Field
            id="wiz-ext-upstream"
            label="Model ID at the provider"
            info={`The exact name ${formatProviderLabel(form.provider)} uses. For Azure it is the name of your deployment.`}
          >
            <input
              id="wiz-ext-upstream"
              data-testid="wiz-upstream-model"
              type="text"
              spellCheck={false}
              placeholder={EXTERNAL_UPSTREAM_PLACEHOLDERS[form.provider]}
              value={form.upstreamModelId}
              onChange={(e) => setForm({ upstreamModelId: e.target.value })}
              className={MONO}
            />
          </Field>
          <FormatSelect
            id="wiz-ext-wire"
            testId="wiz-ext-wire"
            wizard={wizard}
            options={['openai', 'anthropic', 'genai']}
          />
          <Field
            id="wiz-ext-apibase"
            label="API address"
            optional={!addressNeeded}
            info="Must be a public https:// address. Leave it empty to use the address saved with the key, or the provider’s own."
            className="sm:col-span-2"
          >
            <input
              id="wiz-ext-apibase"
              data-testid="wiz-ext-apibase"
              type="url"
              spellCheck={false}
              placeholder={credential?.apiBase ? `From the key: ${credential.apiBase}` : 'https://api.example.com/v1'}
              value={form.apiBase}
              onChange={(e) => setForm({ apiBase: e.target.value })}
              className={MONO}
            />
          </Field>
        </div>
      </Card>
      <NameCard
        wizard={wizard}
        ids={{ name: 'wiz-ext-display', model: 'wiz-ext-model-id', tier: 'wiz-ext-tier' }}
        placeholders={{ name: 'GPT-4.1 from OpenAI', model: 'ext-gpt-4.1' }}
      />
    </>
  );
}

/** Step 2: how the gateway reaches the model, and what it is called. */
export function ConnectionStep({ wizard }: { wizard: ModelWizard }) {
  const { sourceChoice } = wizard.form;
  return (
    <div data-testid="model-wizard-panel-2" className="space-y-4">
      <StepTitle
        title={
          sourceChoice === 'vertex_model_garden_maas'
            ? 'Which model?'
            : sourceChoice === 'vertex_dedicated_endpoint'
              ? 'Which endpoint?'
              : 'Which provider?'
        }
      />
      {sourceChoice === 'vertex_model_garden_maas' ? <GardenFields wizard={wizard} /> : null}
      {sourceChoice === 'vertex_dedicated_endpoint' ? <EndpointFields wizard={wizard} /> : null}
      {sourceChoice === 'external_provider_key' ? <ExternalFields wizard={wizard} /> : null}
    </div>
  );
}
