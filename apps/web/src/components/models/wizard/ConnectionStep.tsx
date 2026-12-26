import { ChevronDown, Plus, RefreshCw, Server, ShieldCheck, SlidersHorizontal, Tag, Trash2, Waypoints } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import type { ModelProvider, ModelTier, ModelWireProtocol } from '@agy/shared';
import { cn } from '../../../utils/cn';
import { formatProviderLabel, pluralize } from '../../../utils/format';
import { ModelVendorIcon } from '../../icons/BrandIcons';
import { ToggleSwitch } from '../../settings/SettingsShared';
import { Card } from '../../ui/Card';
import { Chip, IconTile } from '../../ui/Chip';
import {
  AWS_BEDROCK_REGIONS,
  DEFAULT_API_VERSION,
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
  regionInfo,
  regionPlaceholder,
}: {
  wizard: ModelWizard;
  projectId: string;
  regionId: string;
  regions: readonly string[];
  regionInfo: string;
  regionPlaceholder: string;
}) {
  const { form, setForm } = wizard;
  const listId = `${regionId}-options`;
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
      <Field id={regionId} label="Region" info={regionInfo}>
        <input
          id={regionId}
          data-testid={regionId}
          type="text"
          list={listId}
          spellCheck={false}
          placeholder={regionPlaceholder}
          value={form.vertexLocation}
          onChange={(e) => setForm({ vertexLocation: e.target.value })}
          className={MONO}
        />
        <datalist id={listId}>
          {regions.map((region) => (
            <option key={region} value={region} />
          ))}
        </datalist>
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
        <Field id={ids.name} label="Display name">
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
          info="Groups models by pricing and capability tier for budget and downgrade routing."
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
          info="Lowercase identifier used by Antigravity and workstations to request this model."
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
            regionPlaceholder="global or us-central1"
            regionInfo="Most ready-made models answer from global. Pick or type any Vertex AI region when your data must stay there."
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
  const selectedEp = endpoints.find((ep) => ep.endpointId === form.vertexEndpointId.trim()) ?? null;
  const deployedModels = selectedEp?.deployedModels ?? [];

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
            {discovering ? 'Discovering…' : 'Discover endpoints'}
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
                    {ep.dedicatedEndpointDns ? (
                      <span className="block truncate font-mono-tabular text-caption text-plot">
                        {ep.dedicatedEndpointDns}
                      </span>
                    ) : null}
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
          <Field
            id="wiz-dedicated-dns"
            label="Dedicated endpoint DNS"
            optional
            info="Auto-filled from Vertex AI when your endpoint uses Dedicated DNS (for example https://123456.us-central1-999.prediction.vertexai.goog). Leave blank for standard regional endpoints."
            className="sm:col-span-2"
          >
            <input
              id="wiz-dedicated-dns"
              data-testid="wiz-dedicated-dns"
              type="text"
              spellCheck={false}
              placeholder="https://1234567890.us-central1-123456789.prediction.vertexai.goog"
              value={form.apiBase}
              onChange={(e) => setForm({ apiBase: e.target.value })}
              className={MONO}
            />
          </Field>
          <ProjectAndRegion
            wizard={wizard}
            projectId="wiz-dedicated-project"
            regionId="wiz-dedicated-location"
            regions={VERTEX_DEDICATED_REGIONS}
            regionPlaceholder="us-central1"
            regionInfo="Dedicated endpoints always run in a specific Google Cloud region (not global). Pick or type any Vertex AI region."
          />
          <VendorSelect
            id="wiz-dedicated-provider"
            wizard={wizard}
            options={[...VERTEX_MAAS_PROVIDERS, 'custom_openai']}
            onChange={(provider) =>
              setForm({
                provider,
                wireProtocol: defaultWireProtocolFor('vertex_dedicated_endpoint', provider),
              })
            }
          />
          <FormatSelect
            id="wiz-dedicated-wire"
            testId="wiz-dedicated-wire"
            wizard={wizard}
            options={['openai', 'genai']}
          />
          {deployedModels.length > 0 ? (
            <Field
              id="wiz-dedicated-deployed-model"
              label="Deployed model on endpoint"
              optional
              info="Models discovered on this endpoint. Choosing one fills the served model name below."
              className="sm:col-span-2"
            >
              <select
                id="wiz-dedicated-deployed-model"
                data-testid="wiz-dedicated-deployed-model"
                value={
                  deployedModels.find(
                    (dm) => (dm.model || dm.displayName) === form.upstreamModelId.trim(),
                  )?.id ?? ''
                }
                onChange={(e) => {
                  const dm = deployedModels.find((item) => item.id === e.target.value);
                  if (!dm) return;
                  setForm({ upstreamModelId: dm.model || dm.displayName });
                }}
                className="ledger-input"
              >
                <option value="">Choose a deployed model…</option>
                {deployedModels.map((dm) => (
                  <option key={dm.id} value={dm.id}>
                    {dm.displayName} {dm.model ? `(${dm.model})` : `(ID ${dm.id})`}
                  </option>
                ))}
              </select>
            </Field>
          ) : null}
          <Field
            id="wiz-dedicated-upstream"
            label="Model name on the endpoint"
            optional
            info="Only needed when the endpoint serves more than one model or requires an explicit OpenAI model name."
            className="sm:col-span-2"
          >
            <input
              id="wiz-dedicated-upstream"
              data-testid="wiz-dedicated-upstream"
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
  const { form, setForm, credential, urlPolicy } = wizard;
  const [showAdvanced, setShowAdvanced] = useState(
    () =>
      form.extraHeaders.length > 0 ||
      Boolean(form.authHeaderName.trim()) ||
      Boolean(form.authHeaderPrefix),
  );
  const keyless = form.provider === 'custom_openai' && form.allowKeylessAuth;
  const addressNeeded =
    (form.provider === 'azure_openai' || form.provider === 'custom_openai') &&
    (keyless || !credential?.apiBase);

  const addHeader = () =>
    setForm((now) => ({ extraHeaders: [...now.extraHeaders, { key: '', value: '' }] }));
  const updateHeader = (idx: number, patch: Partial<{ key: string; value: string }>) =>
    setForm((now) => ({
      extraHeaders: now.extraHeaders.map((row, i) => (i === idx ? { ...row, ...patch } : row)),
    }));
  const removeHeader = (idx: number) =>
    setForm((now) => ({ extraHeaders: now.extraHeaders.filter((_, i) => i !== idx) }));

  return (
    <>
      <ProviderKeyCard wizard={wizard} />
      <Card icon={Waypoints} title="Connection" className="[--i:1]">
        <div className={FIELDS}>
          <Field
            id="wiz-ext-upstream"
            label="Model ID at the provider"
            info={`The exact name ${formatProviderLabel(form.provider)} uses. For Azure it is the name of your deployment; for AWS Bedrock it is the model or inference profile ID.`}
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

          {form.provider === 'azure_openai' ? (
            <Field
              id="wiz-ext-apiversion"
              label="Azure API version"
              info="Overrides the version saved with the key, if any."
              className="sm:col-span-2"
            >
              <input
                id="wiz-ext-apiversion"
                data-testid="wiz-ext-apiversion"
                type="text"
                spellCheck={false}
                placeholder={credential?.apiVersion || DEFAULT_API_VERSION}
                value={form.apiVersion}
                onChange={(e) => setForm({ apiVersion: e.target.value })}
                className={MONO}
              />
            </Field>
          ) : null}

          {form.provider === 'aws_bedrock' ? (
            <Field
              id="wiz-ext-aws-region"
              label="AWS region"
              info="The AWS region where your Bedrock model or cross-region inference profile is enabled (for example us-east-1)."
              className="sm:col-span-2"
            >
              <input
                id="wiz-ext-aws-region"
                data-testid="wiz-ext-aws-region"
                type="text"
                list="wiz-aws-bedrock-regions"
                spellCheck={false}
                placeholder="us-east-1"
                value={form.awsRegion}
                onChange={(e) => setForm({ awsRegion: e.target.value })}
                className={MONO}
              />
              <datalist id="wiz-aws-bedrock-regions">
                {AWS_BEDROCK_REGIONS.map((region) => (
                  <option key={region} value={region} />
                ))}
              </datalist>
            </Field>
          ) : null}

          <Field
            id="wiz-ext-apibase"
            label="API address"
            optional={!addressNeeded}
            info={
              urlPolicy.allowPrivateVpcEndpoints
                ? 'Use an https:// URL, or an approved private VPC endpoint (cloud metadata and loopback hosts remain blocked).'
                : 'Must be a public https:// address. Leave empty to use the address saved with the key, or the provider’s own. Private VPC endpoints can be enabled in Guardrails.'
            }
            className="sm:col-span-2"
          >
            <input
              id="wiz-ext-apibase"
              data-testid="wiz-ext-apibase"
              type="url"
              spellCheck={false}
              placeholder={
                !keyless && credential?.apiBase
                  ? `From the key: ${credential.apiBase}`
                  : form.provider === 'custom_openai' && urlPolicy.allowPrivateVpcEndpoints
                    ? 'https://vllm.internal/v1 or http://10.0.1.25:8000/v1'
                    : 'https://api.example.com/v1'
              }
              value={form.apiBase}
              onChange={(e) => setForm({ apiBase: e.target.value })}
              className={MONO}
            />
          </Field>

          {form.provider === 'custom_openai' ? (
            <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-line bg-paper px-3.5 py-2.5">
              <div className="min-w-0 flex-1">
                <p className="flex items-center gap-1.5 text-small font-semibold text-ink">
                  <ShieldCheck className="size-4 text-plot" strokeWidth={1.75} aria-hidden="true" />
                  Keyless internal VPC server
                  {urlPolicy.allowPrivateVpcEndpoints ? (
                    <Chip tone="good">Private VPC enabled</Chip>
                  ) : (
                    <Chip tone="plain">Public HTTPS only</Chip>
                  )}
                </p>
                <p className="mt-0.5 text-caption text-mid">
                  Skip API key authentication for self-hosted vLLM, SGLang, Ollama, or Private Service Connect servers inside your VPC.
                </p>
              </div>
              <ToggleSwitch
                id="wiz-allow-keyless-auth"
                testId="wiz-allow-keyless-auth"
                label="Keyless internal VPC server"
                checked={form.allowKeylessAuth}
                onChange={(checked) =>
                  setForm({
                    allowKeylessAuth: checked,
                    ...(checked ? { credentialId: '', oneTimeKey: '' } : {}),
                  })
                }
              />
            </div>
          ) : null}

          <div className="sm:col-span-2 border-t border-line pt-3">
            <button
              type="button"
              data-testid="wiz-toggle-custom-headers"
              aria-expanded={showAdvanced}
              onClick={() => setShowAdvanced((v) => !v)}
              className="flex w-full items-center justify-between gap-2 text-left text-small font-medium text-ink hover:text-plot"
            >
              <span className="flex items-center gap-2">
                <SlidersHorizontal className="size-3.5 text-muted" aria-hidden="true" />
                Custom HTTP headers &amp; auth header
                {form.extraHeaders.length > 0 || form.authHeaderName.trim() ? (
                  <Chip tone="blue">
                    {form.extraHeaders.filter((h) => h.key.trim()).length + (form.authHeaderName.trim() ? 1 : 0)} set
                  </Chip>
                ) : null}
              </span>
              <ChevronDown
                className={cn('size-4 text-muted transition-transform', showAdvanced && 'rotate-180')}
                aria-hidden="true"
              />
            </button>

            {showAdvanced ? (
              <div className="anim-fade mt-3 space-y-3.5 rounded-xl border border-line bg-paper p-3.5">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Field
                    id="wiz-auth-header-name"
                    label="Custom auth header name"
                    optional
                    info="Override Authorization with a custom header such as Ocp-Apim-Subscription-Key or X-API-Key."
                  >
                    <input
                      id="wiz-auth-header-name"
                      data-testid="wiz-auth-header-name"
                      type="text"
                      spellCheck={false}
                      placeholder="Authorization"
                      value={form.authHeaderName}
                      onChange={(e) => setForm({ authHeaderName: e.target.value })}
                      className={MONO}
                    />
                  </Field>
                  <Field
                    id="wiz-auth-header-prefix"
                    label="Auth header prefix"
                    optional
                    info="Scheme prefix before the key (for example Bearer). Leave empty if the header takes the raw key."
                  >
                    <input
                      id="wiz-auth-header-prefix"
                      data-testid="wiz-auth-header-prefix"
                      type="text"
                      spellCheck={false}
                      placeholder="Bearer"
                      value={form.authHeaderPrefix}
                      onChange={(e) => setForm({ authHeaderPrefix: e.target.value })}
                      className={MONO}
                    />
                  </Field>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-caption font-medium text-mid">Extra HTTP headers</span>
                    <button
                      type="button"
                      data-testid="wiz-add-extra-header"
                      onClick={addHeader}
                      className="ledger-btn-secondary ledger-btn-sm"
                    >
                      <Plus className="size-3.5" aria-hidden="true" />
                      Add header
                    </button>
                  </div>
                  {form.extraHeaders.length === 0 ? (
                    <p className="text-caption text-muted">
                      No custom headers. Add gateway routing headers like HTTP-Referer, X-Title, or api-key.
                    </p>
                  ) : (
                    <div className="space-y-2">
                      {form.extraHeaders.map((row, idx) => (
                        <div key={idx} className="flex items-center gap-2">
                          <input
                            type="text"
                            aria-label={`Header ${idx + 1} name`}
                            data-testid={`wiz-extra-header-key-${idx}`}
                            spellCheck={false}
                            placeholder="X-Custom-Header"
                            value={row.key}
                            onChange={(e) => updateHeader(idx, { key: e.target.value })}
                            className={cn(MONO, 'flex-1')}
                          />
                          <input
                            type="text"
                            aria-label={`Header ${idx + 1} value`}
                            data-testid={`wiz-extra-header-val-${idx}`}
                            spellCheck={false}
                            placeholder="value"
                            value={row.value}
                            onChange={(e) => updateHeader(idx, { value: e.target.value })}
                            className={cn(MONO, 'flex-1')}
                          />
                          <button
                            type="button"
                            aria-label={`Remove header ${idx + 1}`}
                            onClick={() => removeHeader(idx)}
                            className="grid size-9 shrink-0 place-items-center rounded-lg border border-line text-muted transition-colors hover:border-status-blocked-border hover:bg-bad-soft hover:text-bad"
                          >
                            <Trash2 className="size-3.5" aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ) : null}
          </div>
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
            ? 'Model and connection'
            : sourceChoice === 'vertex_dedicated_endpoint'
              ? 'Endpoint and connection'
              : 'Provider and connection'
        }
      />
      {sourceChoice === 'vertex_model_garden_maas' ? <GardenFields wizard={wizard} /> : null}
      {sourceChoice === 'vertex_dedicated_endpoint' ? <EndpointFields wizard={wizard} /> : null}
      {sourceChoice === 'external_provider_key' ? <ExternalFields wizard={wizard} /> : null}
    </div>
  );
}
