import { CircleAlert, RefreshCw, TriangleAlert } from 'lucide-react';
import { Notice } from '../../access/controls';
import { CheckField } from '../../access/fields';
import { IdpLiveTestChecklist } from '../IdpLiveTestChecklist';
import type { IdpWizard } from './useIdpWizard';

export function StepTest({ wizard }: { wizard: IdpWizard }) {
  const { testResult: result, stale } = wizard;
  const fresh = result && !stale ? result : null;
  const failed = fresh && (fresh.overallStatus === 'failed' || !fresh.canApply);
  return (
    <div className="space-y-4">
      {wizard.testError ? (
        <Notice
          tone="bad"
          icon={CircleAlert}
          role="alert"
          testId="wizard-live-test-error"
          action={
            <button
              type="button"
              data-testid="wizard-run-live-test-btn"
              disabled={wizard.testing}
              onClick={() => void wizard.runTest()}
              className="ledger-btn-secondary ledger-btn-sm"
            >
              <RefreshCw className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
              Try again
            </button>
          }
        >
          <strong className="font-semibold">The test could not run.</strong> {wizard.testError}
        </Notice>
      ) : null}

      {failed ? (
        <Notice tone="bad" icon={CircleAlert} testId="wizard-critical-failure-note">
          Resolve the failed checks above or in the previous step, then re-run the test to continue.
        </Notice>
      ) : fresh?.overallStatus === 'warning' ? (
        <div data-testid="wizard-warning-ack-label">
          <Notice tone="warn" icon={TriangleAlert}>
            <CheckField
              id="wizard-ack-warning"
              testId="wizard-ack-warning"
              checked={wizard.warningAccepted}
              onChange={wizard.setWarningAccepted}
              hint="Users will be provisioned on sign-in until directory read access is configured."
            >
              Acknowledge warnings and continue
            </CheckField>
          </Notice>
        </div>
      ) : null}

      <IdpLiveTestChecklist
        result={result}
        loading={wizard.testing}
        stale={stale}
        onRerun={() => void wizard.runTest()}
        testUserEmail={wizard.testUserEmail}
        onTestUserEmailChange={wizard.setTestUserEmail}
        sampleGroups={wizard.sampleGroups}
        onSampleGroupsChange={wizard.setSampleGroups}
        showUserTester
      />
    </div>
  );
}
