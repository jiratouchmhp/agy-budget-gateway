import {
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { Check, Copy, ShieldCheck } from 'lucide-react';
import {
  changeOwnPassword,
  disableMfa,
  enrollMfa,
  verifyMfa,
  type MfaEnrollResponse,
} from '../api/client';
import { SessionContext } from '../session';
import { Callout } from './ui/Callout';
import { Dialog } from './ui/Dialog';

/** Password and two-step verification for people who sign in with an email and password. */

const MIN_PASSWORD = 10;

type DialogLocale = 'en' | 'th';

function messageOf(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

function Problem({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-body text-status-blocked">
      {children}
    </p>
  );
}

function PasswordField({
  label,
  value,
  onChange,
  autoComplete,
  hint,
  testId,
  th = false,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  autoComplete: 'current-password' | 'new-password';
  hint?: string;
  testId: string;
  th?: boolean;
}) {
  const id = useId();
  const [shown, setShown] = useState(false);
  const toggleText = shown ? (th ? 'ซ่อน' : 'Hide') : th ? 'แสดง' : 'Show';
  return (
    <div>
      <div className="flex items-baseline justify-between">
        <label htmlFor={id} className="ledger-label">
          {label}
        </label>
        <button
          type="button"
          onClick={() => setShown((v) => !v)}
          aria-label={th ? `${toggleText}${label}` : `${shown ? 'Hide' : 'Show'} ${label.toLowerCase()}`}
          className="rounded text-small text-plot hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
        >
          {toggleText}
        </button>
      </div>
      <input
        id={id}
        data-testid={testId}
        type={shown ? 'text' : 'password'}
        autoComplete={autoComplete}
        required
        value={value}
        onChange={(e) => onChange(e.target.value)}
        className="ledger-input"
      />
      {hint ? <p className="ledger-hint">{hint}</p> : null}
    </div>
  );
}

function CodeField({ value, onChange, th = false }: { value: string; onChange: (value: string) => void; th?: boolean }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id} className="ledger-label">
        {th ? 'รหัส 6 หลักจากแอปยืนยันตัวตน' : '6-digit code from your authenticator app'}
      </label>
      <input
        id={id}
        data-testid="mfa-verify-code"
        type="text"
        inputMode="numeric"
        autoComplete="one-time-code"
        required
        maxLength={6}
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/\D/g, '').slice(0, 6))}
        className="ledger-input font-mono-tabular"
      />
    </div>
  );
}

export function ChangePasswordDialog({ onClose, locale = 'en' }: { onClose: () => void; locale?: DialogLocale }) {
  const session = useContext(SessionContext);
  const th = locale === 'th';
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState('');
  const [again, setAgain] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setProblem(null);
    if (next.length < MIN_PASSWORD) {
      return setProblem(th ? `ใช้รหัสผ่านอย่างน้อย ${MIN_PASSWORD} ตัวอักษร` : `Use at least ${MIN_PASSWORD} characters.`);
    }
    if (!/[A-Za-z]/.test(next) || !/[0-9]/.test(next)) {
      return setProblem(
        th
          ? 'รหัสผ่านต้องมีตัวอักษรอย่างน้อย 1 ตัวและตัวเลขอย่างน้อย 1 ตัว'
          : 'Include at least one letter and one number.',
      );
    }
    if (next !== again) {
      return setProblem(th ? 'รหัสผ่านใหม่ทั้งสองช่องไม่ตรงกัน' : 'New passwords do not match.');
    }
    if (next === current) {
      return setProblem(th ? 'เลือกใช้รหัสผ่านใหม่ที่ต่างจากรหัสผ่านเดิม' : 'New password must differ from your current password.');
    }
    setBusy(true);
    try {
      await changeOwnPassword(current, next);
      await session?.refresh();
      setDone(true);
    } catch (err) {
      setProblem(
        messageOf(
          err,
          th
            ? 'ไม่สามารถเปลี่ยนรหัสผ่านได้ โปรดตรวจสอบรหัสผ่านปัจจุบันแล้วลองอีกครั้ง'
            : 'The password was not changed. Check your current password and try again.',
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <Dialog
        title={th ? 'เปลี่ยนรหัสผ่านแล้ว' : 'Password changed'}
        testId="change-password-modal"
        onClose={onClose}
        footer={
          <button type="button" onClick={onClose} className="ledger-btn-primary">
            {th ? 'เสร็จสิ้น' : 'Done'}
          </button>
        }
      >
        <p data-testid="change-pw-success" className="text-body text-mid">
          {th ? 'ใช้รหัสผ่านใหม่นี้ในการเข้าสู่ระบบครั้งถัดไป' : 'Use the new password the next time you sign in.'}
        </p>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={th ? 'เปลี่ยนรหัสผ่าน' : 'Change password'}
      testId="change-password-modal"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className="ledger-btn-secondary">
            {th ? 'ยกเลิก' : 'Cancel'}
          </button>
          <button type="submit" form="change-password-form" disabled={busy} className="ledger-btn-primary">
            {busy ? (th ? 'กำลังเปลี่ยน…' : 'Changing…') : th ? 'เปลี่ยนรหัสผ่าน' : 'Change password'}
          </button>
        </>
      }
    >
      <form id="change-password-form" onSubmit={submit} className="space-y-4 pt-2">
        {problem ? <Problem>{problem}</Problem> : null}
        <PasswordField
          label={th ? 'รหัสผ่านปัจจุบัน' : 'Current password'}
          testId="change-pw-current"
          autoComplete="current-password"
          value={current}
          onChange={setCurrent}
          th={th}
        />
        <PasswordField
          label={th ? 'รหัสผ่านใหม่' : 'New password'}
          testId="change-pw-new"
          autoComplete="new-password"
          hint={th ? `อย่างน้อย ${MIN_PASSWORD} ตัวอักษร พร้อมตัวอักษรและตัวเลข` : `At least ${MIN_PASSWORD} characters with a letter and a number.`}
          value={next}
          onChange={setNext}
          th={th}
        />
        <PasswordField
          label={th ? 'ยืนยันรหัสผ่านใหม่' : 'Confirm new password'}
          testId="change-pw-confirm"
          autoComplete="new-password"
          value={again}
          onChange={setAgain}
          th={th}
        />
      </form>
    </Dialog>
  );
}

function CopyRow({ label, value, testId, th = false }: { label: string; value: string; testId: string; th?: boolean }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <div>
      <div className="flex items-baseline justify-between gap-3">
        <span className="ledger-label">{label}</span>
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard
              ?.writeText(value.replace(/\s/g, ''))
              .then(() => {
                setCopied(true);
                if (timerRef.current !== null) window.clearTimeout(timerRef.current);
                timerRef.current = window.setTimeout(() => {
                  timerRef.current = null;
                  setCopied(false);
                }, 1800);
              })
              .catch(() => {});
          }}
          className="rounded text-small text-plot hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-plot/40"
        >
          {copied ? (th ? 'คัดลอกแล้ว' : 'Copied') : th ? 'คัดลอก' : 'Copy'}
        </button>
      </div>
      <code data-testid={testId} className="block rounded-lg border border-line bg-paper px-3 py-2 text-small break-all text-ink select-all">
        {value}
      </code>
    </div>
  );
}

export function TwoStepDialog({
  enabled,
  onChange,
  onClose,
  locale = 'en',
}: {
  enabled: boolean;
  onChange: (enabled: boolean) => void;
  onClose: () => void;
  locale?: DialogLocale;
}) {
  const session = useContext(SessionContext);
  const th = locale === 'th';
  // The dialog keeps the state it opened with, so turning it on does not flip to the "turn off" form.
  const [turningOff] = useState(enabled);
  const [setup, setSetup] = useState<MfaEnrollResponse | null>(null);
  const [code, setCode] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [recoveryCodes, setRecoveryCodes] = useState<string[]>([]);
  const [copiedCodes, setCopiedCodes] = useState(false);
  const [savedConfirmed, setSavedConfirmed] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (turningOff) return;
    let current = true;
    enrollMfa()
      .then((res) => current && setSetup(res))
      .catch(
        (err) =>
          current &&
          setProblem(
            messageOf(
              err,
              th
                ? 'ไม่สามารถสร้างคีย์ตั้งค่าได้ โปรดปิดหน้าต่างแล้วลองอีกครั้ง'
                : 'A setup key could not be created. Close this and try again.',
            ),
          ),
      );
    return () => {
      current = false;
    };
  }, [turningOff, th]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setProblem(null);
    if (code.length !== 6) return setProblem(th ? 'กรอกรหัสให้ครบทั้ง 6 หลัก' : 'Enter the 6-digit code.');
    setBusy(true);
    try {
      if (turningOff) {
        const res = await disableMfa({ currentPassword: password, totpCode: code });
        onChange(res.mfaEnabled);
        await session?.refresh();
        setDone(true);
      } else {
        const res = await verifyMfa(code);
        const codes = res.recoveryCodes ?? setup?.recoveryCodes ?? [];
        setRecoveryCodes(codes);
        setSavedConfirmed(codes.length === 0);
        onChange(res.mfaEnabled);
        // Defer session refresh until the user confirms they saved their one-time recovery codes,
        // preventing parent gates (such as PasswordRotationScreen) from unmounting this modal early.
        if (codes.length === 0) {
          await session?.refresh();
        }
        setDone(true);
      }
    } catch (err) {
      setProblem(
        messageOf(
          err,
          th
            ? 'รหัสไม่ถูกต้อง โปรดรอรหัสถัดไปแล้วลองอีกครั้ง'
            : 'Invalid verification code. Wait for the next code and try again.',
        ),
      );
    } finally {
      setBusy(false);
    }
  }

  function handleCopyAllCodes() {
    if (recoveryCodes.length === 0) return;
    void navigator.clipboard
      ?.writeText(recoveryCodes.join('\n'))
      .then(() => {
        setCopiedCodes(true);
        if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
        copyTimerRef.current = window.setTimeout(() => {
          copyTimerRef.current = null;
          setCopiedCodes(false);
        }, 2000);
      })
      .catch(() => {});
  }

  if (done) {
    const showingRecoveryCodes = !turningOff && recoveryCodes.length > 0;
    const mustConfirm = showingRecoveryCodes && !savedConfirmed;
    const finishAndClose = () => {
      if (mustConfirm) return;
      if (showingRecoveryCodes) {
        void session?.refresh();
      }
      onClose();
    };
    return (
      <Dialog
        title={
          turningOff
            ? th
              ? 'ปิดการยืนยันสองขั้นตอนแล้ว'
              : 'Two-step verification is off'
            : th
              ? 'เปิดการยืนยันสองขั้นตอนแล้ว'
              : 'Two-step verification is on'
        }
        icon={!turningOff ? ShieldCheck : undefined}
        tone={!turningOff ? 'good' : 'blue'}
        testId="totp-mfa-modal"
        busy={mustConfirm}
        onClose={finishAndClose}
        footer={
          <button
            type="button"
            data-testid="btn-mfa-done"
            disabled={mustConfirm}
            onClick={finishAndClose}
            className="ledger-btn-primary"
          >
            {th ? 'เสร็จสิ้น' : 'Done'}
          </button>
        }
      >
        <div className="space-y-4">
          <p className="text-body text-mid">
            {turningOff
              ? th
                ? 'ขณะนี้คุณเข้าสู่ระบบด้วยรหัสผ่านเพียงอย่างเดียว'
                : 'You now sign in with your password only.'
              : th
                ? 'ระบบจะขอรหัสจากแอปยืนยันตัวตนทุกครั้งที่คุณเข้าสู่ระบบ'
                : 'You will be asked for a code from your authenticator app each time you sign in.'}
          </p>

          {showingRecoveryCodes ? (
            <>
              <Callout
                tone="warn"
                title={
                  th
                    ? `บันทึกรหัสสำรองฉุกเฉินทั้ง ${recoveryCodes.length} รหัสนี้ทันที`
                    : `Save your ${recoveryCodes.length} single-use recovery codes now`
                }
              >
                <p className="text-mid">
                  {th
                    ? 'รหัสเหล่านี้จะแสดงเพียงครั้งเดียว เก็บไว้ในตัวจัดการรหัสผ่านหรือที่ปลอดภัย หากทำโทรศัพท์หายสามารถใช้แต่ละรหัสเข้าสู่ระบบได้ 1 ครั้ง'
                    : 'These codes are shown only once. Store them in a password manager — each code can be used once if you lose your authenticator device.'}
                </p>
              </Callout>

              <div className="rounded-xl border border-line bg-paper p-3.5">
                <div className="mb-2.5 flex items-center justify-between gap-2">
                  <span className="text-caption font-semibold text-mid">
                    {th ? 'รหัสสำรองแบบใช้ครั้งเดียว' : 'Backup recovery codes'}
                  </span>
                  <button
                    type="button"
                    data-testid="btn-copy-recovery-codes"
                    onClick={handleCopyAllCodes}
                    className="ledger-btn-secondary px-2.5 py-1 text-caption"
                  >
                    {copiedCodes ? (
                      <>
                        <Check className="size-3.5 text-good" strokeWidth={2} aria-hidden="true" />
                        {th ? 'คัดลอกทั้งหมดแล้ว' : 'Copied all'}
                      </>
                    ) : (
                      <>
                        <Copy className="size-3.5" strokeWidth={1.75} aria-hidden="true" />
                        {th ? 'คัดลอกทั้งหมด' : 'Copy all'}
                      </>
                    )}
                  </button>
                </div>
                <ul
                  data-testid="mfa-recovery-codes"
                  className="grid grid-cols-2 gap-2"
                >
                  {recoveryCodes.map((rc) => (
                    <li
                      key={rc}
                      className="rounded-lg border border-line bg-card px-2.5 py-1.5 text-center font-code text-small text-ink select-all"
                    >
                      {rc}
                    </li>
                  ))}
                </ul>
              </div>

              <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line bg-paper px-3 py-2.5 text-small text-ink">
                <input
                  type="checkbox"
                  data-testid="mfa-recovery-saved-checkbox"
                  checked={savedConfirmed}
                  onChange={(e) => setSavedConfirmed(e.target.checked)}
                  className="mt-0.5 size-4 shrink-0 rounded"
                />
                <span>
                  {th
                    ? 'ฉันได้บันทึกรหัสสำรองเหล่านี้ไว้ในที่ปลอดภัยแล้ว'
                    : 'I have saved these recovery codes in a safe place'}
                </span>
              </label>
            </>
          ) : null}
        </div>
      </Dialog>
    );
  }

  return (
    <Dialog
      title={
        turningOff
          ? th
            ? 'ปิดการยืนยันสองขั้นตอน'
            : 'Turn off two-step verification'
          : th
            ? 'เปิดการยืนยันสองขั้นตอน'
            : 'Turn on two-step verification'
      }
      testId="totp-mfa-modal"
      onClose={onClose}
      busy={busy}
      footer={
        <>
          <button type="button" onClick={onClose} disabled={busy} className="ledger-btn-secondary">
            {th ? 'ยกเลิก' : 'Cancel'}
          </button>
          <button
            type="submit"
            form="two-step-form"
            data-testid={turningOff ? 'btn-disable-totp-mfa' : 'btn-verify-totp-mfa'}
            disabled={busy || (!turningOff && !setup)}
            className={turningOff ? 'ledger-btn-danger' : 'ledger-btn-primary'}
          >
            {busy ? (th ? 'กำลังตรวจสอบ…' : 'Checking…') : turningOff ? (th ? 'ปิดใช้งาน' : 'Turn off') : th ? 'เปิดใช้งาน' : 'Turn on'}
          </button>
        </>
      }
    >
      <form id="two-step-form" onSubmit={submit} className="space-y-4 pt-2">
        {problem ? <Problem>{problem}</Problem> : null}
        {turningOff ? (
          <PasswordField
            label={th ? 'รหัสผ่านปัจจุบัน' : 'Current password'}
            testId="mfa-disable-password"
            autoComplete="current-password"
            value={password}
            onChange={setPassword}
            th={th}
          />
        ) : setup ? (
          <>
            <p className="text-body text-mid">
              {th
                ? 'เพิ่มคีย์นี้ลงในแอปยืนยันตัวตน เช่น Google Authenticator แล้วกรอกรหัสที่แสดง'
                : 'Add this key to an authenticator app, such as Google Authenticator, then enter the code it shows.'}
            </p>
            <CopyRow
              label={th ? 'คีย์ตั้งค่า' : 'Setup key'}
              testId="mfa-base32-secret"
              value={setup.secretBase32.replace(/(.{4})/g, '$1 ').trim()}
              th={th}
            />
            <CopyRow
              label={th ? 'ลิงก์ตั้งค่า (URI)' : 'Setup URI (optional)'}
              testId="mfa-otpauth-uri"
              value={setup.otpauthUri}
              th={th}
            />
          </>
        ) : problem ? null : (
          <p className="text-body text-mid">{th ? 'กำลังสร้างคีย์ตั้งค่า…' : 'Creating a setup key…'}</p>
        )}
        <CodeField value={code} onChange={setCode} th={th} />
      </form>
    </Dialog>
  );
}
