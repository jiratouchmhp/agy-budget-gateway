import { Cloud, CreditCard, Globe, KeyRound, Route, Server } from 'lucide-react';
import type { ModelProvider } from '@agy/shared';
import { Chip, IconTile } from '../../ui/Chip';
import { VendorMark } from '../../ui/Face';
import { EXTERNAL_PROVIDERS, VERTEX_MAAS_PROVIDERS } from './constants';
import { ChoiceCard, ChoiceGroup, StepTitle } from './parts';
import type { ModelWizard } from './useModelWizard';

function Logos({ providers }: { providers: readonly ModelProvider[] }) {
  return (
    <span className="mb-3 flex flex-wrap gap-1">
      {providers.map((p) => (
        <VendorMark key={p} provider={p} size={26} />
      ))}
    </span>
  );
}

/** Step 1: where the model runs. */
export function SourceStep({ wizard }: { wizard: ModelWizard }) {
  const { form, chooseSource, external, modelGardenMaasOnly } = wizard;
  const facts = external
    ? [
        { icon: Route, label: 'Requests', value: 'Leave Google Cloud', warn: true },
        { icon: KeyRound, label: 'Sign-in', value: 'A provider key you add', warn: false },
        { icon: CreditCard, label: 'Bill', value: 'From the provider. Costs here are estimates', warn: true },
      ]
    : [
        { icon: Route, label: 'Requests', value: 'Stay in Google Cloud', warn: false },
        { icon: KeyRound, label: 'Authentication', value: 'Gateway service account (keyless)', warn: false },
        { icon: CreditCard, label: 'Billing', value: 'Google Cloud billing', warn: false },
      ];
  return (
    <div data-testid="model-wizard-panel-1" className="space-y-4">
      <StepTitle title="Deployment source" />
      <ChoiceGroup
        label="Deployment source"
        className={modelGardenMaasOnly ? 'grid grid-cols-1 gap-3' : 'grid grid-cols-1 gap-3 md:grid-cols-3'}
      >
        <ChoiceCard
          testId="source-card-vertex_model_garden_maas"
          selected={form.sourceChoice === 'vertex_model_garden_maas'}
          onSelect={() => chooseSource('vertex_model_garden_maas')}
          icon={Cloud}
          title="Vertex AI Model Garden"
          text="Ready-made models that Google hosts for you."
        >
          <Logos providers={VERTEX_MAAS_PROVIDERS.filter((p) => p !== 'vertex_partner').slice(0, 8)} />
          <span className="flex flex-wrap gap-1.5">
            <Chip tone="blue" className="bg-card!">
              Recommended
            </Chip>
            <Chip>No key needed</Chip>
          </span>
        </ChoiceCard>
        {!modelGardenMaasOnly ? (
          <>
            <ChoiceCard
              order={1}
              testId="source-card-vertex_dedicated_endpoint"
              selected={form.sourceChoice === 'vertex_dedicated_endpoint'}
              onSelect={() => chooseSource('vertex_dedicated_endpoint')}
              icon={Server}
              title="Your Vertex AI endpoint"
              text="A tuned or open model that you run in your own project."
            >
              <span className="flex flex-wrap gap-1.5">
                <Chip>Your own model</Chip>
                <Chip>No key needed</Chip>
              </span>
            </ChoiceCard>
            <ChoiceCard
              order={2}
              testId="source-card-external_provider_key"
              selected={form.sourceChoice === 'external_provider_key'}
              onSelect={() => chooseSource('external_provider_key')}
              icon={Globe}
              tone="warn"
              title="External provider or custom endpoint"
              text="Connect directly to a third-party provider or an OpenAI-compatible server."
            >
              <Logos providers={EXTERNAL_PROVIDERS} />
              <span className="flex flex-wrap gap-1.5">
                <Chip tone="warn">Leaves Google Cloud</Chip>
                <Chip>Key needed</Chip>
              </span>
            </ChoiceCard>
          </>
        ) : null}
      </ChoiceGroup>

      <dl
        aria-label="What this choice means"
        className="anim-rise grid grid-cols-1 divide-y divide-line rounded-2xl border border-line bg-card shadow-[var(--elevation-card)] [--i:3] sm:grid-cols-3 sm:divide-x sm:divide-y-0"
      >
        {facts.map((fact) => (
          <div key={fact.label} className="flex items-center gap-3 p-3.5">
            <IconTile icon={fact.icon} tone={fact.warn ? 'warn' : 'good'} />
            <div className="min-w-0">
              <dt className="text-caption text-muted">{fact.label}</dt>
              <dd key={fact.value} className="anim-fade text-small font-semibold text-ink">
                {fact.value}
              </dd>
            </div>
          </div>
        ))}
      </dl>
    </div>
  );
}
